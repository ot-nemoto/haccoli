#!/usr/bin/env python3
"""PreToolUse フック: gh の Issue / PR 操作と git push が開発手順に沿っているかを確認する。

Claude Code から呼ばれる。標準入力の JSON の tool_input.command を読み、
ルール違反があれば理由を標準エラーに出して終了コード 2 で終わる（= コマンドをブロック）。

チェック対象:
- gh issue create / gh pr create: 決められた Label が必須、--web は禁止
- gh pr create: 本文に Closes #<番号> が必須、--fill は禁止
- gh issue edit / gh pr edit: --add-label は決められた Label のみ
- gh api（REST。クラウドのセッションでは gh issue / gh pr が使えないため、こちらを使う）
  - POST repos/{owner}/{repo}/issues: 決められた Label が必須
  - POST repos/{owner}/{repo}/pulls: 本文に Closes #<番号> が必須（Label は作成後に付ける）
  - POST / PUT repos/{owner}/{repo}/issues/<番号>/labels、PATCH repos/{owner}/{repo}/issues/<番号>:
    Label は決められたものだけ
  - 中身を確認できない --input -（標準入力）で上の操作をするのは禁止
- git push: master / main / develop への直接 push と、refspec の + による force push は禁止
  （--force などは permissions.deny で止める。引数なしや HEAD の push は今いるブランチを
  調べないと判定できないため、ここで調べる）

コマンドの書き方によっては見落とすことがある（変数に入れたブランチ名、エイリアス、スクリプトの中など）。
確実に止めるには、GitHub のブランチ保護を使う。
"""

import fnmatch
import json
import os
import re
import shlex
import subprocess
import sys
from pathlib import Path

ALLOWED_LABELS = {"enhancement", "fix", "testing", "documentation", "ci"}
PROTECTED_BRANCHES = ("master", "main", "develop")
CLOSES_RE = re.compile(r"\b(close[sd]?|fix(e[sd])?|resolve[sd]?)\s+#\d+", re.IGNORECASE)


def get_command(payload):
    cmd = (payload.get("tool_input") or {}).get("command")
    if isinstance(cmd, list):
        # 例: ["bash", "-lc", "gh pr create ..."]
        return shlex.join(str(c) for c in cmd)
    return cmd if isinstance(cmd, str) else ""


# ShellReader が、サブシェルや $(...) の始まりと終わりを表すために出す印
PUSH, POP = "push", "pop"
SHELL_ON_LINE_RE = re.compile(r"(^|[;&|(])\s*((env|sudo|command|exec)\s+)?(\S*/)?(ba|z|da)?sh(\s|$)")
REDIRECT_RE = re.compile(r"&>>?|<<<|<>|>>|>\||[<>]&?")
HEREDOC_RE = re.compile(r"<<(-?)[ \t]*((?:'[^'\n]*'|\"[^\"\n]*\"|\\.|[^\s;&|()<>'\"\\])+)")
BACKQUOTE_RE = re.compile(r"`((?:[^`\\]|\\.)*)`", re.S)


class ShellReader:
    """シェルのコマンド文字列を読み、実行されるコマンドごとのトークン列に分ける。

    events に、トークン列（リスト）と、サブシェルの範囲を表す PUSH / POP を、実行される順に入れる。
    - $(...)・`...`・<(...) の中は、引用符の中にあっても、別のコマンドとして取り出す
    - コメント、リダイレクト、ヒアドキュメントの本文は取り除く（本文の中の $(...) は取り出す）
    """

    def __init__(self, text):
        self.text = text
        self.pos = 0
        self.events = []
        self.heredocs = []  # まだ本文を読んでいないヒアドキュメント

    def nested(self, text):
        """別の文字列を、サブシェルで実行されるコマンドとして読む。"""
        self.events.append(PUSH)
        self.events += read_events(text)
        self.events.append(POP)

    def read_script(self, in_substitution=False):
        """終わりまで（in_substitution なら、対応する閉じ括弧まで）読む。"""
        text = self.text
        segment, word = [], None  # word は読んでいる途中の語（None は語の外）
        drop_next = False  # 次の語はリダイレクト先なので捨てる
        depth = 0

        def end_word():
            nonlocal word, drop_next
            if word is not None:
                if not drop_next:
                    segment.append(word)
                drop_next = False
            word = None

        def end_segment():
            nonlocal segment, drop_next
            end_word()
            drop_next = False
            if segment:
                self.events.append(segment)
            segment = []

        while self.pos < len(text):
            c = text[self.pos]
            two = text[self.pos:self.pos + 2]
            if two == "\\\n":  # 行の継続は、コマンドの区切りではない
                self.pos += 2
            elif text.startswith("\\\r\n", self.pos):
                self.pos += 3
            elif c == "\\":
                word = (word or "") + text[self.pos + 1:self.pos + 2]
                self.pos += 2
            elif c == "'":
                end = text.find("'", self.pos + 1)
                if end < 0:
                    raise ValueError("引用符が閉じていない")
                word = (word or "") + text[self.pos + 1:end]
                self.pos = end + 1
            elif two == "$'":
                self.pos += 2
                word = (word or "") + self.read_ansi_c()
            elif c == '"' or two == '$"':
                self.pos += len(two) if c == "$" else 1
                word = (word or "") + self.read_double_quoted()
            elif two in ("$(", "<(", ">("):
                word = (word or "") + self.read_substitution()
            elif c == "`":
                word = (word or "") + self.read_backquoted()
            elif c == "#" and word is None:
                end = text.find("\n", self.pos)
                self.pos = len(text) if end < 0 else end
            elif c in "<>" or two == "&>":
                if word is not None and word.isdigit():
                    word = None  # 2> のような番号
                end_word()
                if two == "<<" and not text.startswith("<<<", self.pos):
                    self.read_heredoc_start()
                else:
                    self.pos = REDIRECT_RE.match(text, self.pos).end()
                    drop_next = True
            elif c == "\n":
                end_segment()
                self.pos += 1
                self.skip_heredoc_bodies()
            elif c == "(":
                end_segment()
                self.events.append(PUSH)
                depth += 1
                self.pos += 1
            elif c == ")":
                end_segment()
                self.pos += 1
                if depth == 0 and in_substitution:
                    return
                self.events.append(POP)
                depth = max(0, depth - 1)
            elif c in ";&|":
                end_segment()
                self.pos += 1
            elif c in " \t\r":
                end_word()
                self.pos += 1
            else:
                word = (word or "") + c
                self.pos += 1
        end_segment()
        if in_substitution:
            raise ValueError("$( が閉じていない")

    def read_ansi_c(self):
        out = ""
        while self.pos < len(self.text):
            c = self.text[self.pos]
            if c == "'":
                self.pos += 1
                return out
            if c == "\\":
                self.pos += 1
                c = self.text[self.pos:self.pos + 1]
                c = {"n": "\n", "t": "\t"}.get(c, c)
            out += c
            self.pos += 1
        raise ValueError("引用符が閉じていない")

    def read_double_quoted(self, until_end=False):
        """二重引用符の中を読む。until_end は、ヒアドキュメントの本文（引用符で終わらない）を読むとき。"""
        out = ""
        while self.pos < len(self.text):
            c = self.text[self.pos]
            if c == '"' and not until_end:
                self.pos += 1
                return out
            if c == "\\":
                following = self.text[self.pos + 1:self.pos + 2]
                if following != "\n":
                    out += following if following in '$`"\\' else c + following
                self.pos += 2
            elif self.text.startswith("$(", self.pos):
                out += self.read_substitution()
            elif c == "`":
                out += self.read_backquoted()
            else:
                out += c
                self.pos += 1
        if until_end:
            return out
        raise ValueError("引用符が閉じていない")

    def read_substitution(self):
        """$(...) や <(...) の中をコマンドとして読み、元の文字列を返す。"""
        start = self.pos
        self.pos += 2
        outer, self.heredocs = self.heredocs, []
        self.events.append(PUSH)
        self.read_script(in_substitution=True)
        self.events.append(POP)
        self.heredocs = outer
        return self.text[start:self.pos]

    def read_backquoted(self):
        m = BACKQUOTE_RE.match(self.text, self.pos)
        if not m:
            raise ValueError("` が閉じていない")
        self.pos = m.end()
        self.nested(re.sub(r"\\([`$\\])", r"\1", m.group(1)))
        return m.group(0)

    def read_heredoc_start(self):
        m = HEREDOC_RE.match(self.text, self.pos)
        if not m:
            self.pos += 2
            return
        self.pos = m.end()
        self.heredocs.append({
            "strip_tabs": bool(m.group(1)),
            "delimiter": re.sub(r"['\"\\]", "", m.group(2)),
            "literal": bool(re.search(r"['\"\\]", m.group(2))),
            "start": m.start(),
        })

    def skip_heredoc_bodies(self):
        text = self.text
        docs, self.heredocs = self.heredocs, []
        for doc in docs:
            body_start = line_start = self.pos
            while line_start < len(text):
                line_end = text.find("\n", line_start)
                line_end = len(text) if line_end < 0 else line_end
                line = text[line_start:line_end].rstrip("\r")
                if (line.lstrip("\t") if doc["strip_tabs"] else line) == doc["delimiter"]:
                    break
                line_start = line_end + 1
            else:
                continue  # 終わりの印がない（ヒアドキュメントではなかった）ときは、読み飛ばさない
            body = text[body_start:line_start]
            command_line = text[text.rfind("\n", 0, doc["start"]) + 1:text.find("\n", doc["start"])]
            if SHELL_ON_LINE_RE.search(command_line):
                self.nested(body)  # bash <<EOF のように、本文がコマンドとして実行される
            elif not doc["literal"]:
                reader = ShellReader(body)
                try:
                    reader.read_double_quoted(until_end=True)
                except ValueError:
                    pass
                self.events += reader.events
            self.pos = min(line_end + 1, len(text))


def read_events(command):
    reader = ShellReader(command)
    try:
        reader.read_script()
    except ValueError:
        pass  # 引用符の対応が取れないなど、解析できないところから先は判断しない
    return reader.events


ASSIGNMENT_RE = re.compile(r"^\w+\+?=")
RESERVED_WORDS = {"if", "then", "else", "elif", "do", "while", "until", "!", "{"}
# 後ろに書いたコマンドを実行するコマンドと、そのオプションのうち値を 1 つ取るもの
WRAPPERS = {
    "env": {"-u", "--unset", "-C", "--chdir"},
    "sudo": {"-u", "--user", "-g", "--group"},
    "xargs": {"-I", "-n", "-P", "-L", "-d", "-a", "-s", "-E"},
    "timeout": {"-s", "--signal", "-k", "--kill-after"},
    "nice": {"-n"},
    "stdbuf": {"-i", "-o", "-e"},
    "time": {"-f", "-o"},
    "exec": {"-a"},
    "command": set(), "builtin": set(), "nohup": set(),
}
FIND_EXEC_OPTIONS = {"-exec", "-execdir", "-ok", "-okdir"}


def strip_prefix(tokens):
    """変数の代入・予約語・env などを取り除き、実行されるコマンドから始まるトークン列を返す。"""
    i = 0
    while i < len(tokens):
        name = Path(tokens[i]).name
        if ASSIGNMENT_RE.match(tokens[i]) or tokens[i] in RESERVED_WORDS:
            i += 1
        elif name in WRAPPERS:
            i += 1
            while i < len(tokens) and tokens[i].startswith("-"):
                i += 2 if tokens[i] in WRAPPERS[name] else 1
            if name == "timeout":
                i += 1  # 制限時間
        elif name == "find" and (execs := [j for j in range(i, len(tokens)) if tokens[j] in FIND_EXEC_OPTIONS]):
            i = execs[0] + 1
        else:
            break
    return tokens[i:]


def shell_script(tokens):
    """bash -c '...' や eval '...' で実行される文字列。それ以外は None。"""
    name = Path(tokens[0]).name
    if name == "eval":
        return " ".join(tokens[1:])
    if name in ("bash", "sh", "zsh", "dash"):
        j = 1
        while j < len(tokens) and tokens[j].startswith(("-", "+")):
            if re.match(r"^-[a-z]*c$", tokens[j]):
                return tokens[j + 1] if j + 1 < len(tokens) else None
            # -o pipefail や -euo pipefail は、次の語が値になる
            j += 2 if re.match(r"^[-+][a-z]*[oO]$", tokens[j]) else 1
    return None


def read_commands(command, depth=0):
    """実行されるコマンドのトークン列と PUSH / POP を、実行される順に返す。"""
    for event in read_events(command):
        if isinstance(event, str):
            yield event
            continue
        tokens = strip_prefix(event)
        if not tokens:
            continue
        script = shell_script(tokens) if depth < 5 else None
        if script is None:
            yield tokens
        else:
            yield PUSH
            yield from read_commands(script, depth + 1)
            yield POP


def find_gh_call(tokens):
    """tokens が gh の呼び出しなら (サブコマンド, 動詞, 以降の引数) を返す。それ以外は None。

    gh api の場合は ("api", None, 以降の引数) を返す。
    """
    if Path(tokens[0]).name != "gh":
        return None
    rest = tokens[1:]
    words = [
        t for j, t in enumerate(rest)
        if not t.startswith("-") and not (j > 0 and rest[j - 1] in ("-R", "--repo"))
    ]
    if len(words) >= 2 and words[0] in ("issue", "pr"):
        return words[0], words[1], rest
    if words and words[0] == "api":
        return "api", None, rest[rest.index("api") + 1:]
    return None


# git のサブコマンドより前に書くオプションのうち、値を 1 つ取るもの
GIT_VALUE_OPTIONS = {"-C", "-c", "--git-dir", "--work-tree", "--namespace", "--exec-path"}
PUSH_VALUE_OPTIONS = {"-o", "--push-option", "--repo", "--receive-pack", "--exec"}
NEW_BRANCH_OPTIONS = {"-b", "-B", "-c", "-C", "--create", "--force-create", "--orphan"}
# -bfix/1 や --create=fix/1 のように、値を続けて書いた形
NEW_BRANCH_JOINED_RE = re.compile(r"^(?:-[bBcC]|--(?:create|force-create|orphan)=)(.+)$")
TOPLEVEL_RE = re.compile(r"\$\(\s*git rev-parse --show-toplevel\s*(?:2>\s*/dev/null\s*)?\)")
CURRENT_BRANCH_RE = re.compile(r"git branch --show-current|git rev-parse --abbrev-ref HEAD")


class GitState:
    """コマンドを順にたどるあいだの、作業フォルダと、切り替えたブランチ。"""

    def __init__(self, cwd, branches=None, stack=(), previous=None):
        self.cwd = cwd  # 分からなくなったら None
        self.previous = previous  # cd - で戻るフォルダ
        self.stack = list(stack)  # pushd で積んだフォルダ
        self.branches = dict(branches or {})  # {フォルダ: 切り替えたブランチ（分からなければ None）}

    def copy(self):
        return GitState(self.cwd, self.branches, self.stack, self.previous)

    @staticmethod
    def resolve(base, path):
        if base is not None and TOPLEVEL_RE.search(path):
            top = GitState.git(base, "rev-parse", "--show-toplevel")
            if top is None:
                return None
            path = TOPLEVEL_RE.sub(lambda m: top, path)
        path = os.path.expanduser(os.path.expandvars(path))
        if "$" in path or "`" in path or (base is None and not os.path.isabs(path)):
            return None
        return os.path.normpath(os.path.join(base or "", path))

    def change_dir(self, args):
        args = [a for a in args if a not in ("-L", "-P", "--")]
        target = args[0] if args else "~"
        folder = self.previous if target == "-" else self.resolve(self.cwd, target)
        self.previous, self.cwd = self.cwd, folder

    @staticmethod
    def git(folder, *args):
        try:
            p = subprocess.run(["git", "-C", folder, *args], capture_output=True, text=True, timeout=5)
        except (OSError, subprocess.SubprocessError):
            return None
        return p.stdout.strip() if p.returncode == 0 else None

    def current_branch(self, folder):
        if folder is None:
            return None
        if folder in self.branches:
            return self.branches[folder]
        return self.git(folder, "symbolic-ref", "--short", "-q", "HEAD")

    def default_push_branch(self, folder):
        """引数なしの git push の push 先。"""
        if folder is not None and folder not in self.branches:
            # 上流の設定によっては、今いるブランチと違う名前のブランチに push される
            ref = self.git(folder, "rev-parse", "--symbolic-full-name", "@{push}")
            if ref and ref.startswith("refs/remotes/"):
                return ref.split("/", 3)[-1]
        return self.current_branch(folder)

    def is_file_restore(self, folder, name):
        """git checkout <名前> が、ブランチの切り替えではなく、ファイルを戻す操作か。"""
        return (os.path.exists(os.path.join(folder, name))
                and self.git(folder, "rev-parse", "-q", "--verify", f"refs/heads/{name}") is None)

    def switch(self, folder, sub, args):
        """git checkout / git switch のあとのブランチを覚える。"""
        if folder is None:
            return
        for j, a in enumerate(args):
            if m := NEW_BRANCH_JOINED_RE.match(a):
                self.branches[folder] = m.group(1)
                return
            if a in NEW_BRANCH_OPTIONS:
                self.branches[folder] = args[j + 1] if j + 1 < len(args) else None
                return
        if "--" in args:
            return  # ファイルを戻す操作
        names = [a for a in args if a == "-" or not a.startswith("-")]
        if len(names) == 1 and (sub == "switch" or not self.is_file_restore(folder, names[0])):
            name = names[0]
            if any(a == "-t" or a.startswith("--track") for a in args):
                name = name.partition("/")[2]  # origin/fix/1 から、fix/1 というブランチを作る
            self.branches[folder] = None if name == "-" or "$" in name else name

    def rename(self, folder, args):
        """git branch -m のあとのブランチを覚える。"""
        names = [a for a in args if not a.startswith("-")]
        if folder is None or not names or not any(a in ("-m", "-M", "--move") for a in args):
            return
        if len(names) == 1 or names[0] == self.current_branch(folder):
            self.branches[folder] = names[-1]


def parse_git(tokens, cwd):
    """git の呼び出しから (作業フォルダ, サブコマンド, 以降の引数) を取り出す。"""
    folder = cwd
    i = 1
    while i < len(tokens) and tokens[i].startswith("-"):
        if tokens[i] == "-C" and i + 1 < len(tokens):
            folder = GitState.resolve(folder, tokens[i + 1])
        i += 2 if tokens[i] in GIT_VALUE_OPTIONS else 1
    return folder, (tokens[i] if i < len(tokens) else ""), tokens[i + 1:]


def protected_targets(target):
    """push 先の名前（ワイルドカードを含むことがある）に当たる、直接 push を禁止しているブランチ。"""
    name = re.sub(r"^(refs/)?heads/", "", target or "")
    if "*" in name:
        return [b for b in PROTECTED_BRANCHES if fnmatch.fnmatchcase(b, name)]
    return [name] if name in PROTECTED_BRANCHES else []


def check_push(args, folder, state):
    positional, options = [], []
    j = 0
    while j < len(args):
        if args[j] in PUSH_VALUE_OPTIONS:
            j += 1
        elif args[j].startswith("-"):
            options.append(args[j])
        else:
            positional.append(args[j])
        j += 1
    if "--dry-run" in options or "-n" in options:
        return []

    advice = "作業ブランチに push して PR を出してください。どうしても必要なときは、理由を添えてユーザーに依頼してください。"
    if any(o in options for o in ("--all", "--branches", "--mirror")):
        return ["すべてのブランチをまとめて push すると、デフォルトブランチにも push されます。" + advice]

    errors = []
    targets = []
    refspecs = positional[1:]
    if not refspecs and "--tags" not in options:
        targets.append(state.default_push_branch(folder))
    for spec in refspecs:
        if spec.startswith("+"):
            errors.append(f"{spec}: refspec の + は force push になります。必要なときは、理由を添えてユーザーに依頼してください。")
            spec = spec[1:]
        source, colon, target = spec.partition(":")
        if spec == ":":
            target = "*"  # 両方にある同じ名前のブランチをすべて push する
        elif not colon:
            target = source
        if target in ("HEAD", "@") or CURRENT_BRANCH_RE.search(target):
            target = state.current_branch(folder)
        targets.append(target)
    for target in targets:
        if hit := protected_targets(target):
            errors.append(f"{'・'.join(hit)} に直接 push しようとしています。" + advice)
    return errors


def option_values(args, long_name, short_name=None):
    values = []
    for j, arg in enumerate(args):
        if arg in (long_name, short_name) and j + 1 < len(args):
            values.append(args[j + 1])
        elif arg.startswith(long_name + "="):
            values.append(arg.split("=", 1)[1])
    return values


def split_labels(values):
    return [l.strip() for v in values for l in v.split(",") if l.strip()]


def unknown_label_error(labels):
    unknown = sorted(set(labels) - ALLOWED_LABELS)
    if unknown:
        return (
            "使えない Label があります: " + ", ".join(unknown)
            + "。次から選んでください: " + ", ".join(sorted(ALLOWED_LABELS))
        )
    return None


def has_closes(args, command, cwd):
    """PR 本文に Closes #N があるか。本文を確認できない場合は None を返す。"""
    bodies = option_values(args, "--body", "-b")
    unknown = False
    for path in option_values(args, "--body-file", "-F"):
        if path == "-":
            # 標準入力（ヒアドキュメントなど）は、コマンド全体の中から探す
            bodies.append(command)
            continue
        p = Path(path)
        if not p.is_absolute() and cwd:
            p = Path(cwd) / p
        try:
            bodies.append(p.read_text(encoding="utf-8"))
        except OSError:
            # 同じコマンド内の cd などで場所が変わる場合があるため、読めなければ判断しない
            unknown = True
    if any(CLOSES_RE.search(b) for b in bodies):
        return True
    return None if unknown else False


def check_create(kind, args, command, cwd):
    errors = []

    if "--web" in args or "-w" in args:
        errors.append("--web は使わず、コマンドラインで作成してください。")

    labels = split_labels(option_values(args, "--label", "-l"))
    if not labels:
        errors.append(
            "--label がありません。次から 1 つ以上付けてください: " + ", ".join(sorted(ALLOWED_LABELS))
        )
    elif err := unknown_label_error(labels):
        errors.append(err)

    if kind == "pr":
        if any(a in args for a in ("--fill", "-f", "--fill-first", "--fill-verbose")):
            errors.append("--fill は使わず、--body で Closes #<Issue番号> を含む本文を指定してください。")
        if has_closes(args, command, cwd) is False:
            errors.append("PR の本文に Closes #<Issue番号> がありません。Issue に紐づけてください。")

    return errors


def check_edit(args):
    err = unknown_label_error(split_labels(option_values(args, "--add-label")))
    return [err] if err else []


# gh api のオプションのうち、値を 1 つ取るもの
API_VALUE_OPTIONS = {
    "-X", "--method", "-f", "--raw-field", "-F", "--field", "-H", "--header",
    "--input", "-q", "--jq", "-t", "--template", "--hostname", "-p", "--preview", "--cache",
}
API_FIELD_OPTIONS = {"-f", "--raw-field", "-F", "--field"}
REPO_PATH = r"repos/[^/]+/[^/]+"
ISSUE_CREATE_RE = re.compile(rf"^{REPO_PATH}/issues$")
PULL_CREATE_RE = re.compile(rf"^{REPO_PATH}/pulls$")
ISSUE_LABELS_RE = re.compile(rf"^{REPO_PATH}/issues/\d+/labels$")
ISSUE_UPDATE_RE = re.compile(rf"^{REPO_PATH}/issues/\d+$")


def resolve_path(path, cwd):
    p = Path(path)
    if not p.is_absolute() and cwd:
        p = Path(cwd) / p
    return p


def parse_api_call(args, cwd):
    """gh api の引数から、メソッド・エンドポイント・フィールドを取り出す。

    戻り値の fields は {キー: [値, ...]}。値を確認できないものは None を入れる。
    input は --input の指定（"-"、ファイルの中身の dict、読めなければ None、指定なしなら False）。
    stdin は、標準入力から値を読む指定（--input - か -F <キー>=@-）があるか。
    """
    method = None
    endpoint = None
    fields = {}
    input_spec = False
    has_field = False
    stdin = False
    j = 0
    while j < len(args):
        arg = args[j]
        name, value = arg, None
        if arg.startswith("--") and "=" in arg:
            name, value = arg.split("=", 1)
        elif len(arg) > 2 and arg[0] == "-" and arg[1] != "-" and arg[:2] in API_VALUE_OPTIONS:
            # -XPOST や -fkey=value のように、短いオプションと値を続けて書いた場合
            name, value = arg[:2], arg[2:]
        if name in API_VALUE_OPTIONS:
            if value is None:
                if j + 1 >= len(args):
                    break
                value = args[j + 1]
                j += 1
            if name in ("-X", "--method"):
                method = value.upper()
            elif name in API_FIELD_OPTIONS:
                has_field = True
                key, _, raw = value.partition("=")
                if name in ("-F", "--field") and raw.startswith("@"):
                    # -F key=@file はファイルの中身を値にする（@- は標準入力）
                    src = raw[1:]
                    if src == "-":
                        stdin = True
                    try:
                        raw = None if src == "-" else resolve_path(src, cwd).read_text(encoding="utf-8")
                    except OSError:
                        raw = None
                fields.setdefault(key, []).append(raw)
            elif name == "--input":
                if value == "-":
                    input_spec = "-"
                    stdin = True
                else:
                    try:
                        input_spec = json.loads(resolve_path(value, cwd).read_text(encoding="utf-8"))
                    except (OSError, ValueError):
                        input_spec = None
        elif not arg.startswith("-") and endpoint is None:
            endpoint = arg
        j += 1

    if method is None:
        method = "POST" if has_field or input_spec is not False else "GET"
    endpoint = (endpoint or "").split("?", 1)[0]
    # https://api.github.com/repos/... のように URL で書いた場合は、ホストまでを取り除く
    endpoint = re.sub(r"^https?://[^/]+", "", endpoint).strip("/")
    return method, endpoint, fields, input_spec, stdin


def api_labels(fields, input_spec):
    """付けようとしている Label の一覧。確認できない場合は None。"""
    labels = []
    unknown = False
    for key in ("labels[]", "labels"):
        for v in fields.get(key, []):
            if v is None:
                unknown = True
            else:
                labels += split_labels([v])
    if isinstance(input_spec, dict):
        value = input_spec.get("labels")
        if isinstance(value, list):
            labels += [l if isinstance(l, str) else (l or {}).get("name", "") for l in value]
        elif isinstance(value, str):
            labels += split_labels([value])
    elif input_spec is None:
        unknown = True
    return None if unknown and not labels else labels


def api_body(fields, input_spec):
    """本文。確認できない場合は None。"""
    for v in fields.get("body", []):
        return v
    if isinstance(input_spec, dict):
        return input_spec.get("body") or ""
    if input_spec is None:
        return None
    return ""


def check_api(args, cwd):
    method, endpoint, fields, input_spec, stdin = parse_api_call(args, cwd)
    kind = None
    if method == "POST" and ISSUE_CREATE_RE.match(endpoint):
        kind = "issue"
    elif method == "POST" and PULL_CREATE_RE.match(endpoint):
        kind = "pr"
    elif method in ("POST", "PUT") and ISSUE_LABELS_RE.match(endpoint):
        kind = "labels"
    elif method == "PATCH" and ISSUE_UPDATE_RE.match(endpoint):
        kind = "update"
    if kind is None:
        return []

    if stdin:
        return [
            f"{method} {endpoint}: 標準入力（--input - や -F <キー>=@-）では中身を確認できません。"
            "本文などを先にファイルに書き、--input <ファイル> か -F body=@<ファイル> で渡してください。"
        ]

    errors = []
    labels = api_labels(fields, input_spec)
    if kind == "issue":
        if labels == []:
            errors.append(
                "Label がありません。-f 'labels[]=<label>' で次から 1 つ以上付けてください: "
                + ", ".join(sorted(ALLOWED_LABELS))
            )
        elif labels and (err := unknown_label_error(labels)):
            errors.append(err)
    elif kind in ("labels", "update"):
        if labels and (err := unknown_label_error(labels)):
            errors.append(err)
    elif kind == "pr":
        body = api_body(fields, input_spec)
        if body is not None and not CLOSES_RE.search(body):
            errors.append("PR の本文に Closes #<Issue番号> がありません。Issue に紐づけてください。")
    return [f"{method} {endpoint}: {e}" for e in errors]


def check_gh(kind, verb, args, command, cwd):
    if kind == "api":
        return [f"gh api {e}" for e in check_api(args, cwd)]
    if verb == "create":
        found = check_create(kind, args, command, cwd)
    elif verb == "edit":
        found = check_edit(args)
    else:
        return []
    return [f"gh {kind} {verb}: {e}" for e in found]


def main():
    try:
        payload = json.load(sys.stdin)
    except (json.JSONDecodeError, ValueError):
        return 0

    command = get_command(payload)
    if "gh" not in command and "push" not in command:
        return 0

    cwd = payload.get("cwd") or ""
    errors = []
    state = GitState(cwd or os.getcwd())
    outer = []  # サブシェルを抜けたときに戻す状態
    for event in read_commands(command):
        if event == PUSH:
            outer.append(state.copy())
        elif event == POP:
            if outer:
                state = outer.pop()
        elif event[0] == "cd":
            state.change_dir(event[1:])
        elif event[0] == "pushd":
            state.stack.append(state.cwd)
            state.change_dir(event[1:])
        elif event[0] == "popd":
            state.previous, state.cwd = state.cwd, (state.stack.pop() if state.stack else None)
        elif Path(event[0]).name == "git":
            folder, sub, args = parse_git(event, state.cwd)
            if sub in ("checkout", "switch"):
                state.switch(folder, sub, args)
            elif sub == "branch":
                state.rename(folder, args)
            elif sub == "push":
                errors += [f"git push: {e}" for e in check_push(args, folder, state)]
        elif call := find_gh_call(event):
            kind, verb, args = call
            errors += check_gh(kind, verb, args, command, cwd)
            if verb == "checkout" or "--checkout" in args:
                state.branches[state.cwd] = None  # gh pr checkout など。切り替えた先は分からない

    if errors:
        print("開発手順（WORKFLOW）に沿っていないためブロックしました。", file=sys.stderr)
        for e in errors:
            print(f"- {e}", file=sys.stderr)
        return 2
    return 0


if __name__ == "__main__":
    sys.exit(main())
