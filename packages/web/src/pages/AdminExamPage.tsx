import {
  type AdminExamDetail,
  type AdminPublishResponse,
  type AdminSaveDraftRequest,
  type AdminSaveDraftResponse,
  type DraftQuestion,
  type DraftSection,
  EVALUATION_SCALES,
  type Evaluation,
  type EvaluationScale,
  type ExamDraftDefinition,
  sectionHeading,
} from "@provenix/shared";
import { useCallback, useEffect, useRef, useState } from "react";
import { Link, useParams } from "react-router";
import { ApiError, messageOf } from "../api.js";
import { useApi } from "../auth/useApi.js";
import { ConfirmDialog } from "../components/ConfirmDialog.js";
import { Markdown } from "../components/Markdown.js";
import { emptyContent, QuestionField } from "../components/QuestionField.js";
import { useUnsavedChanges } from "../hooks/useUnsavedChanges.js";
import {
  addQuestion,
  addSection,
  allQids,
  canMoveQuestion,
  canRemoveSection,
  draftInputErrors,
  draftState,
  emptyDraft,
  evaluationOf,
  MAX_OPTIONS,
  MAX_QUESTIONS,
  MAX_SECTIONS,
  move,
  moveQuestion,
  moveSection,
  nextOptionId,
  previewQuestion,
  QUESTION_TYPE_LABELS,
  type QuestionType,
  questionCount,
  removeOption,
  removeQuestion,
  removeSection,
  renameOption,
  setMultiple,
  toDraft,
  updateQuestion,
  updateSection,
  withType,
} from "../lib/examDraft.js";
import { formatJst } from "../lib/format.js";
import { evaluationLabel } from "../lib/grading.js";
import { AdminLayout } from "./AdminLayout.js";

/** 課題の編集（docs/design.md §14.7 /admin/exams/:examId） */
export function AdminExamPage() {
  const { examId = "" } = useParams();
  const api = useApi();
  const path = `/admin/exams/${encodeURIComponent(examId)}`;
  const [detail, setDetail] = useState<AdminExamDetail>();
  const [error, setError] = useState<string>();
  /**
   * 編集の状態を作り直す回数。公開・作り直し・競合の後の明示的な読み直しでだけ増やす
   * （最初の読み込みが重なっても〈StrictMode など〉、操作中の状態〈プレビュー・確認〉を消さない）
   */
  const [editorKey, setEditorKey] = useState(0);
  /** 通知は画面で持つ（公開の後に読み直して、編集の状態を作り直しても残す） */
  const [notice, setNotice] = useState<string>();
  /** 最後に出した読み込み。古い応答で新しい表示を上書きしない */
  const latest = useRef(0);

  const fetchDetail = useCallback(async () => {
    const id = ++latest.current;
    try {
      const d = await api<AdminExamDetail>(path);
      if (id !== latest.current) return false;
      setDetail(d);
      setError(undefined);
      return true;
    } catch (e) {
      if (id === latest.current) setError(messageOf(e));
      return false;
    }
  }, [api, path]);

  useEffect(() => {
    void fetchDetail();
  }, [fetchDetail]);

  /** 明示的に読み直し、編集の状態を作り直す（保存していない変更は捨てる） */
  const reload = useCallback(async () => {
    if (await fetchDetail()) setEditorKey((n) => n + 1);
  }, [fetchDetail]);

  return (
    <AdminLayout>
      <p>
        <Link to="/admin/exams">課題の一覧へ</Link>
      </p>
      {error && (
        <p role="alert" className="error">
          {error}
        </p>
      )}
      {!detail && !error && <p>読み込み中…</p>}
      {detail && (
        <Editor
          key={editorKey}
          detail={detail}
          path={path}
          notice={notice}
          onNotice={setNotice}
          onReload={reload}
          onRefresh={async () => {
            await fetchDetail();
          }}
        />
      )}
    </AdminLayout>
  );
}

function Editor(props: {
  detail: AdminExamDetail;
  path: string;
  notice?: string;
  onNotice: (notice: string | undefined) => void;
  /** 読み直して、編集の状態を作り直す（保存していない変更は捨てる） */
  onReload: () => Promise<void>;
  /** 読み直すが、編集の状態は残す（下書きの状態・新しい版の公開を表示に反映する） */
  onRefresh: () => Promise<void>;
}) {
  const { detail, path } = props;
  const api = useApi();
  // 下書きがあれば下書きから、無ければ最新版から編集を始める
  const [def, setDef] = useState<ExamDraftDefinition>(() =>
    detail.draft
      ? detail.draft.definition
      : detail.latest
        ? toDraft(detail.latest)
        : emptyDraft(detail.exam.examId, detail.exam.title),
  );
  const [version, setVersion] = useState(detail.draft?.version ?? 0);
  const [problems, setProblems] = useState(detail.draft?.problems ?? []);
  const [dirty, setDirty] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  /** 下書きとして保存できない値（保存の前に画面で確かめる） */
  const [inputErrors, setInputErrors] = useState<string[]>([]);
  const [conflict, setConflict] = useState(false);
  const { notice, onNotice: setNotice } = props;
  const [mode, setMode] = useState<"edit" | "preview">("edit");
  const [confirming, setConfirming] = useState<"publish" | "rebase">();
  useUnsavedChanges(dirty);

  const latest = detail.exam.latestVersion;
  const stale = draftState(detail.exam) === "stale";
  const update = (next: ExamDraftDefinition) => {
    setDef(next);
    setDirty(true);
    setNotice(undefined);
    // 直したら、保存できない値の表示を更新する（表示中のときだけ）
    if (inputErrors.length > 0) setInputErrors(draftInputErrors(next));
  };

  const fail = (e: unknown) => {
    if (e instanceof ApiError && e.code === "VERSION_CONFLICT") setConflict(true);
    setError(messageOf(e));
    // 新しい版が公開されていた（INVALID_STATE）などを、警告・作り直しの表示に反映する
    if (e instanceof ApiError && e.code === "INVALID_STATE") void props.onRefresh();
  };

  const save = async () => {
    const errors = draftInputErrors(def);
    setInputErrors(errors);
    if (errors.length > 0) {
      setError("保存できない値があります。下の点を直してください。");
      return;
    }
    setBusy(true);
    setError(undefined);
    try {
      const body: AdminSaveDraftRequest = {
        definition: def,
        version,
        // 下書きを初めて作るときは、編集を始めた版を伝える（その後に公開された版を上書きしない）
        ...(version === 0 ? { startedFrom: latest ?? 0 } : {}),
      };
      const res = await api<AdminSaveDraftResponse>(`${path}/draft`, {
        method: "PUT",
        body: JSON.stringify(body),
      });
      setVersion(res.draft.version);
      setProblems(res.problems);
      setDirty(false);
      setNotice(
        res.problems.length > 0
          ? "下書きを保存しました。公開の前に、下の点を直してください。"
          : "下書きを保存しました。",
      );
      // 下書きの保存日時・元にした版（新しい版が公開されていたら警告）を表示に反映する
      await props.onRefresh();
    } catch (e) {
      fail(e);
    } finally {
      setBusy(false);
    }
  };

  /** 下書きを最新版の内容で置き換える。成功してから読み直す（失敗したら画面は変えない） */
  const rebase = async () => {
    if (!detail.latest) return;
    setBusy(true);
    setError(undefined);
    try {
      const body: AdminSaveDraftRequest = {
        definition: toDraft(detail.latest),
        version,
        rebase: true,
      };
      await api<AdminSaveDraftResponse>(`${path}/draft`, {
        method: "PUT",
        body: JSON.stringify(body),
      });
      setDirty(false);
      setNotice(`下書きを最新版（v${latest}）の内容で作り直しました。`);
      await props.onReload();
    } catch (e) {
      fail(e);
    } finally {
      setBusy(false);
    }
  };

  const publish = async () => {
    setBusy(true);
    setError(undefined);
    try {
      const res = await api<AdminPublishResponse>(`${path}/publish`, {
        method: "POST",
        body: JSON.stringify({ version }),
      });
      setConfirming(undefined);
      setNotice(
        res.kind === "published"
          ? `v${res.version} として公開しました。この後に発行する受験から使われます。`
          : `最新版（v${res.version}）と同じ内容のため、新しい版は作りませんでした。`,
      );
      await props.onReload();
    } catch (e) {
      setConfirming(undefined);
      fail(e);
    } finally {
      setBusy(false);
    }
  };

  const canPublish = !dirty && !stale && problems.length === 0 && version > 0;

  return (
    <div className="exam-editor">
      <h1>
        {def.title || detail.exam.title} <span className="muted">{detail.exam.examId}</span>
      </h1>
      <p className="muted">
        最新版：{latest !== undefined ? `v${latest}` : "未公開"}
        {detail.draft &&
          ` ／ 下書きの保存：${formatJst(detail.draft.updatedAt)}（${detail.draft.updatedBy.name}）`}
      </p>
      {notice && (
        <p className="notice" role="status">
          {notice}
        </p>
      )}

      {stale && (
        <div className="notice warning" role="alert">
          この下書きは v{detail.draft?.baseVersion} を元にしていますが、その後に v{latest}{" "}
          が公開されました（CLI
          での投入など）。このままでは公開できません。最新版の内容を確かめ、下書きを作り直してください。
          <p>
            <button type="button" className="secondary" onClick={() => setConfirming("rebase")}>
              最新版から作り直す
            </button>
          </p>
        </div>
      )}
      {confirming === "rebase" && (
        <ConfirmDialog
          title="最新版から作り直す"
          confirmLabel="作り直す"
          busy={busy}
          onConfirm={() => void rebase()}
          onCancel={() => {
            setConfirming(undefined);
            setError(undefined);
          }}
        >
          下書きの内容を、最新版（v{latest}）の内容で置き換えます。
          <strong>下書きで編集した内容は失われます。</strong>
        </ConfirmDialog>
      )}

      <div className="toolbar editor-actions">
        <div className="segmented" role="tablist" aria-label="表示">
          <button
            type="button"
            role="tab"
            aria-selected={mode === "edit"}
            className={mode === "edit" ? "" : "secondary"}
            onClick={() => setMode("edit")}
          >
            編集
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={mode === "preview"}
            className={mode === "preview" ? "" : "secondary"}
            onClick={() => setMode("preview")}
          >
            プレビュー
          </button>
        </div>
        <button type="button" disabled={busy || !dirty} onClick={() => void save()}>
          {busy ? "保存中…" : "下書きを保存"}
        </button>
        <button
          type="button"
          className="secondary"
          disabled={busy || !canPublish}
          onClick={() => setConfirming("publish")}
        >
          公開する
        </button>
        <span className="save-status">
          {dirty ? "保存していない変更があります" : version > 0 ? "保存済み" : "下書きなし"}
        </span>
      </div>
      {!canPublish && !stale && (
        <p className="muted">
          {dirty || version === 0
            ? "公開するには、先に下書きを保存してください。"
            : problems.length > 0
              ? "公開するには、下の点を直して保存してください。"
              : ""}
        </p>
      )}
      {error && (
        <p role="alert" className="error">
          {error}{" "}
          {conflict && (
            <button type="button" className="link" onClick={() => void props.onReload()}>
              再読み込み（この画面の変更は失われます）
            </button>
          )}
        </p>
      )}
      {confirming === "publish" && (
        <ConfirmDialog
          title="課題の公開"
          confirmLabel="公開する"
          busy={busy}
          onConfirm={() => void publish()}
          onCancel={() => setConfirming(undefined)}
        >
          下書きの内容を、新しい版（v{(latest ?? 0) + 1}
          ）として公開します。最新版と同じ内容なら、新しい版は作りません。この後に発行する受験から使われ、発行済みの受験は発行したときの版のままです。
          <strong>公開した版は取り消せません。</strong>
        </ConfirmDialog>
      )}

      {inputErrors.length > 0 && (
        <section className="panel wide-panel problems" aria-label="保存できない値">
          <h2>保存できない値</h2>
          <ul>
            {inputErrors.map((p) => (
              <li key={p}>{p}</li>
            ))}
          </ul>
        </section>
      )}
      {problems.length > 0 && (
        <section className="panel wide-panel problems" aria-label="公開の前に直すべき点">
          <h2>公開の前に直すべき点</h2>
          <ul>
            {problems.map((p) => (
              <li key={p}>{p}</li>
            ))}
          </ul>
        </section>
      )}

      {mode === "edit" ? <DefinitionForm def={def} onChange={update} /> : <Preview def={def} />}

      <section aria-label="版の履歴">
        <h2>版の履歴</h2>
        {detail.versions.length === 0 ? (
          <p>まだ公開していません。</p>
        ) : (
          <table className="list" aria-label="版の履歴">
            <thead>
              <tr>
                <th>版</th>
                <th>題名</th>
                <th>公開日時</th>
              </tr>
            </thead>
            <tbody>
              {detail.versions.map((v) => (
                <tr key={v.version}>
                  <td>v{v.version}</td>
                  <td className="wrap">{v.title}</td>
                  <td>{formatJst(v.publishedAt)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>
    </div>
  );
}

function DefinitionForm(props: {
  def: ExamDraftDefinition;
  onChange: (def: ExamDraftDefinition) => void;
}) {
  const { def } = props;
  const qids = allQids(def);
  // セクションは ID を持たないため、画面だけの ID で部品を結び付ける（並べ替え・削除で、
  // 追加欄の回答形式などの部品の状態が別のセクションに移らないように）
  const seq = useRef(0);
  const newKey = () => `section-${++seq.current}`;
  const [keys, setKeys] = useState<string[]>(() => def.sections.map(() => newKey()));
  const keyOf = (si: number) => keys[si] ?? `section-fallback-${si}`;
  return (
    <form aria-label="課題の編集" onSubmit={(e) => e.preventDefault()}>
      <section className="panel wide-panel">
        <label>
          題名
          <input
            value={def.title}
            maxLength={200}
            onChange={(e) => props.onChange({ ...def, title: e.target.value })}
          />
        </label>
        <label>
          冒頭説明（Markdown）
          <textarea
            rows={6}
            value={def.intro}
            onChange={(e) => props.onChange({ ...def, intro: e.target.value })}
          />
        </label>
      </section>

      {def.sections.map((section, si) => (
        <SectionEditor
          key={keyOf(si)}
          def={def}
          index={si}
          section={section}
          qids={qids}
          onChange={props.onChange}
          onMoveSection={(delta) => {
            props.onChange(moveSection(def, si, delta));
            setKeys(move(keys, si, delta));
          }}
          onRemoveSection={() => {
            if (!canRemoveSection(def, si)) return;
            props.onChange(removeSection(def, si));
            setKeys(keys.filter((_, i) => i !== si));
          }}
        />
      ))}

      <div className="toolbar">
        <button
          type="button"
          className="secondary"
          disabled={def.sections.length >= MAX_SECTIONS}
          onClick={() => {
            props.onChange(addSection(def));
            setKeys([...keys, newKey()]);
          }}
        >
          セクションを追加
        </button>
        {def.sections.length >= MAX_SECTIONS && (
          <span className="muted">セクションは {MAX_SECTIONS} 個までです。</span>
        )}
      </div>
    </form>
  );
}

/** セクション（見出し・説明文・問題）の編集（docs/design.md §16.3） */
function SectionEditor(props: {
  def: ExamDraftDefinition;
  index: number;
  section: DraftSection;
  qids: string[];
  onChange: (def: ExamDraftDefinition) => void;
  onMoveSection: (delta: -1 | 1) => void;
  onRemoveSection: () => void;
}) {
  const { def, index: si, section } = props;
  const [addType, setAddType] = useState<QuestionType>("text");
  const name = `セクション ${si + 1}`;
  const full = questionCount(def) >= MAX_QUESTIONS;
  // 問題 ID の重なりは、課題全体（セクションをまたぐ）で確かめる
  let offset = 0;
  for (let i = 0; i < si; i++) offset += def.sections[i]?.questions.length ?? 0;
  return (
    <section className="panel wide-panel section-editor" aria-label={name}>
      <div className="question-editor-header">
        <h2>
          {name}
          {section.title && <span className="muted">（{sectionHeading(si, section.title)}）</span>}
        </h2>
        <div className="row-actions">
          <button
            type="button"
            className="link"
            disabled={si === 0}
            onClick={() => props.onMoveSection(-1)}
          >
            上へ
          </button>
          <button
            type="button"
            className="link"
            disabled={si === def.sections.length - 1}
            onClick={() => props.onMoveSection(1)}
          >
            下へ
          </button>
          <button
            type="button"
            className="link danger-link"
            disabled={!canRemoveSection(def, si)}
            title={
              canRemoveSection(def, si)
                ? undefined
                : "中に問題があるセクションと、最後の 1 つは削除できません"
            }
            onClick={props.onRemoveSection}
          >
            削除
          </button>
        </div>
      </div>
      <label>
        見出し
        <input
          value={section.title}
          maxLength={200}
          onChange={(e) => props.onChange(updateSection(def, si, { title: e.target.value }))}
        />
      </label>
      <label>
        説明文（Markdown。任意）
        <textarea
          rows={3}
          value={section.body ?? ""}
          onChange={(e) => props.onChange(updateSection(def, si, { body: e.target.value }))}
        />
      </label>
      {section.questions.length === 0 && (
        <p className="muted">このセクションには問題がありません。問題を追加してください。</p>
      )}
      {section.questions.map((q, qi) => (
        <QuestionEditor
          // biome-ignore lint/suspicious/noArrayIndexKey: 部品は状態を持たない（すべて親の値）。ID を key にすると、ID の入力中に作り直されて入力欄から外れる
          key={qi}
          label={`${si + 1}-${qi + 1}`}
          canMoveUp={canMoveQuestion(def, si, qi, -1)}
          canMoveDown={canMoveQuestion(def, si, qi, 1)}
          question={q}
          otherQids={props.qids.filter((_, j) => j !== offset + qi)}
          onChange={(next) => props.onChange(updateQuestion(def, si, qi, next))}
          onMove={(delta) => props.onChange(moveQuestion(def, si, qi, delta))}
          onRemove={() => props.onChange(removeQuestion(def, si, qi))}
        />
      ))}
      <div className="toolbar">
        <label className="inline">
          回答形式
          <select value={addType} onChange={(e) => setAddType(e.target.value as QuestionType)}>
            {(Object.keys(QUESTION_TYPE_LABELS) as QuestionType[]).map((t) => (
              <option key={t} value={t}>
                {QUESTION_TYPE_LABELS[t]}
              </option>
            ))}
          </select>
        </label>
        <button
          type="button"
          className="secondary"
          disabled={full}
          onClick={() => props.onChange(addQuestion(def, si, addType))}
        >
          問題を追加
        </button>
        {full && <span className="muted">問題は全体で {MAX_QUESTIONS} 問までです。</span>}
      </div>
    </section>
  );
}

function QuestionEditor(props: {
  /** 番号（「1-1」の形） */
  label: string;
  canMoveUp: boolean;
  canMoveDown: boolean;
  question: DraftQuestion;
  otherQids: string[];
  onChange: (q: DraftQuestion) => void;
  onMove: (delta: -1 | 1) => void;
  onRemove: () => void;
}) {
  const { question: q, label } = props;
  const set = (patch: Partial<DraftQuestion>) => props.onChange({ ...q, ...patch });
  const evaluation = evaluationOf(q);
  const setEvaluation = (patch: Partial<Evaluation>) =>
    set({ evaluation: { ...evaluation, ...patch } });
  const options = q.options ?? [];
  const num = (v: string) => (v === "" ? undefined : Number(v));

  return (
    <section className="panel wide-panel question-editor" aria-label={label}>
      <div className="question-editor-header">
        <h3>{label}</h3>
        <div className="row-actions">
          <button
            type="button"
            className="link"
            disabled={!props.canMoveUp}
            onClick={() => props.onMove(-1)}
          >
            上へ
          </button>
          <button
            type="button"
            className="link"
            disabled={!props.canMoveDown}
            onClick={() => props.onMove(1)}
          >
            下へ
          </button>
          <button type="button" className="link danger-link" onClick={props.onRemove}>
            削除
          </button>
        </div>
      </div>
      <div className="inline-fields">
        <label>
          回答形式
          <select
            value={q.type}
            onChange={(e) => props.onChange(withType(q, e.target.value as QuestionType))}
          >
            {(Object.keys(QUESTION_TYPE_LABELS) as QuestionType[]).map((t) => (
              <option key={t} value={t}>
                {QUESTION_TYPE_LABELS[t]}
              </option>
            ))}
          </select>
        </label>
        <label>
          問題 ID
          <input
            value={q.qid}
            maxLength={63}
            aria-invalid={props.otherQids.includes(q.qid) ? true : undefined}
            onChange={(e) => set({ qid: e.target.value })}
          />
        </label>
        {q.type === "text" && (
          <label>
            最大文字数
            <input
              type="number"
              min={1}
              max={100_000}
              value={q.maxLength ?? ""}
              onChange={(e) => set({ maxLength: num(e.target.value) })}
            />
          </label>
        )}
        {q.type === "file" && (
          <label>
            最大サイズ（MB）
            <input
              type="number"
              min={1}
              max={20}
              value={q.file?.maxSizeMB ?? ""}
              onChange={(e) => set({ file: { ...q.file, maxSizeMB: num(e.target.value) } })}
            />
          </label>
        )}
        <label>
          評価の段階
          <select
            value={evaluation.scale}
            onChange={(e) => setEvaluation({ scale: Number(e.target.value) as EvaluationScale })}
          >
            {EVALUATION_SCALES.map((n) => (
              <option key={n} value={n}>
                {n} 段階
              </option>
            ))}
          </select>
        </label>
        <label className="inline">
          <input
            type="checkbox"
            checked={evaluation.comment}
            onChange={(e) => setEvaluation({ comment: e.target.checked })}
          />
          採点者のコメント欄を出す
        </label>
      </div>
      <label>
        問題文（Markdown）
        <textarea rows={6} value={q.body} onChange={(e) => set({ body: e.target.value })} />
      </label>

      {q.type === "choice" && (
        <fieldset className="options-editor">
          <legend>選択肢</legend>
          <label className="inline">
            <input
              type="checkbox"
              checked={q.multiple ?? false}
              onChange={(e) => props.onChange(setMultiple(q, e.target.checked))}
            />
            複数選択できる
          </label>
          <table className="list" aria-label={`${label} の選択肢`}>
            <thead>
              <tr>
                <th>ID</th>
                <th>表示</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {options.map((o, j) => (
                <tr
                  // biome-ignore lint/suspicious/noArrayIndexKey: 部品は状態を持たない（すべて親の値）。ID を key にすると、ID の入力中に作り直されて入力欄から外れる
                  key={j}
                >
                  <td>
                    <input
                      aria-label={`選択肢 ${j + 1} の ID`}
                      value={o.id}
                      maxLength={63}
                      size={6}
                      onChange={(e) => props.onChange(renameOption(q, j, e.target.value))}
                    />
                  </td>
                  <td>
                    <input
                      aria-label={`選択肢 ${j + 1} の表示`}
                      value={o.label}
                      maxLength={1_000}
                      onChange={(e) => {
                        const v = e.target.value;
                        set({ options: options.map((x, k) => (k === j ? { ...x, label: v } : x)) });
                      }}
                    />
                  </td>
                  <td>
                    <button
                      type="button"
                      className="link danger-link"
                      onClick={() => props.onChange(removeOption(q, j))}
                    >
                      削除
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          <p>
            <button
              type="button"
              className="secondary"
              disabled={options.length >= MAX_OPTIONS}
              onClick={() =>
                set({
                  options: [...options, { id: nextOptionId(options.map((o) => o.id)), label: "" }],
                })
              }
            >
              選択肢を追加
            </button>
            {options.length >= MAX_OPTIONS && (
              <span className="muted"> 選択肢は {MAX_OPTIONS} 個までです。</span>
            )}
          </p>
        </fieldset>
      )}
    </section>
  );
}

/** 候補者の画面と同じ表示（問題文・回答欄）と、採点者が付ける評価の設定 */
function Preview(props: { def: ExamDraftDefinition }) {
  const { def } = props;
  return (
    <section aria-label="プレビュー" className="exam-preview">
      <p className="muted">
        候補者の画面と同じ表示です（回答はできません）。評価の設定は採点者の画面にだけ使われます。
      </p>
      <h2>{def.title}</h2>
      <Markdown>{def.intro}</Markdown>
      {def.sections.map((section, si) => (
        <section
          // biome-ignore lint/suspicious/noArrayIndexKey: 部品は状態を持たない（すべて親の値）。セクションは ID を持たない
          key={si}
          className="exam-section"
          aria-label={sectionHeading(si, section.title)}
        >
          <h2>{sectionHeading(si, section.title)}</h2>
          {section.body && <Markdown>{section.body}</Markdown>}
          {section.questions.map((q, qi) => {
            const cq = previewQuestion(q);
            return (
              <div
                // biome-ignore lint/suspicious/noArrayIndexKey: 部品は状態を持たない（すべて親の値）。ID を key にすると、ID の入力中に作り直されて入力欄から外れる
                key={qi}
                className="grade-row"
              >
                <div className="grade-answer">
                  <QuestionField
                    label={`${si + 1}-${qi + 1}`}
                    question={cq}
                    field={{ content: emptyContent(cq), version: 0, dirty: false, saving: false }}
                    readOnly
                    asCandidatePreview
                    onChange={() => undefined}
                    onUpload={() => undefined}
                    onReload={() => undefined}
                  />
                </div>
                <div className="grade-input">
                  <h4>評価の設定</h4>
                  <p>{evaluationLabel(evaluationOf(q))}</p>
                </div>
              </div>
            );
          })}
        </section>
      ))}
    </section>
  );
}
