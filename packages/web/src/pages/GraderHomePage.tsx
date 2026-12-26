import {
  ASSIGNMENT_STATUS_LABELS,
  type AssignmentStatus,
  type AttemptStatus,
  GRADABLE_STATUSES,
  type GraderAssignmentSummary,
  type GraderAttemptListItem,
  type GraderAttemptListResponse,
} from "@provenix/shared";
import { useCallback, useEffect, useRef, useState } from "react";
import { Link, useSearchParams } from "react-router";
import { messageOf } from "../api.js";
import { useApi } from "../auth/useApi.js";
import { AdminStatusBadge } from "../components/AdminAttempts.js";
import { ADMIN_STATUS_LABELS, withQuery } from "../lib/admin.js";
import { formatJst } from "../lib/format.js";
import { Layout } from "./Layout.js";

type Tab = "mine" | "all";

/**
 * 採点者のトップ（docs/design.md §9 /grader・§15.7）。
 * 「担当」は自分に割り当てられた受験、「すべての提出」は提出済み以降のすべての受験（見るだけのものを含む）
 */
export function GraderHomePage() {
  const [params, setParams] = useSearchParams();
  const tab: Tab = params.get("tab") === "all" ? "all" : "mine";
  const select = (next: Tab) => {
    const p = new URLSearchParams();
    if (next === "all") p.set("tab", "all");
    setParams(p, { replace: true });
  };

  return (
    <Layout userRole="grader">
      <h1>採点</h1>
      <div className="segmented" role="tablist" aria-label="一覧">
        <button
          type="button"
          role="tab"
          aria-selected={tab === "mine"}
          className={tab === "mine" ? "" : "secondary"}
          onClick={() => select("mine")}
        >
          担当
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === "all"}
          className={tab === "all" ? "" : "secondary"}
          onClick={() => select("all")}
        >
          すべての提出
        </button>
      </div>
      {tab === "mine" ? <MyAssignments /> : <AllAttempts />}
    </Layout>
  );
}

function AssignmentBadge(props: { status: AssignmentStatus }) {
  return (
    <span className={`badge badge-assign-${props.status.toLowerCase()}`}>
      {ASSIGNMENT_STATUS_LABELS[props.status]}
    </span>
  );
}

/** 担当一覧（自分に割り当てられた、提出済み以降の受験） */
function MyAssignments() {
  const api = useApi();
  const [items, setItems] = useState<GraderAssignmentSummary[]>();
  const [error, setError] = useState<string>();

  useEffect(() => {
    api<GraderAssignmentSummary[]>("/grader/assignments")
      .then(setItems)
      .catch((e: unknown) => setError(messageOf(e)));
  }, [api]);

  return (
    <section aria-label="担当">
      {error && (
        <p role="alert" className="error">
          {error}
        </p>
      )}
      {!items && !error && <p>読み込み中…</p>}
      {items?.length === 0 && <p>現在、担当している採点はありません。</p>}
      {items && items.length > 0 && (
        <table className="list" aria-label="担当一覧">
          <thead>
            <tr>
              <th>候補者</th>
              <th>課題</th>
              <th>提出日時</th>
              <th>採点</th>
            </tr>
          </thead>
          <tbody>
            {items.map((a) => (
              <tr key={a.attemptId}>
                <td>
                  <Link to={`/grader/${a.attemptId}`}>{a.candidateName}</Link>
                </td>
                <td>{a.examTitle}</td>
                <td>{a.submittedAt ? formatJst(a.submittedAt) : ""}</td>
                <td>
                  <AssignmentBadge status={a.assignmentStatus} />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </section>
  );
}

const isGradable = (s: string | null): s is AttemptStatus =>
  s !== null && GRADABLE_STATUSES.includes(s as AttemptStatus);

/** すべての提出（提出済み・採点中・採点完了。§15.5）。自分の担当には採点の状態を出す */
function AllAttempts() {
  const api = useApi();
  const [params, setParams] = useSearchParams();
  const rawStatus = params.get("status");
  const status = isGradable(rawStatus) ? rawStatus : "";
  const [items, setItems] = useState<GraderAttemptListItem[]>();
  const [cursor, setCursor] = useState<string>();
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string>();
  const latest = useRef(0);

  const load = useCallback(
    async (opts: { status: string; cursor?: string }) => {
      const id = ++latest.current;
      setLoading(true);
      setError(undefined);
      // 絞り込みを変えたら、前の条件の一覧は消す（新しい条件の結果と取り違えない）
      if (!opts.cursor) {
        setItems(undefined);
        setCursor(undefined);
      }
      try {
        const page = await api<GraderAttemptListResponse>(withQuery("/grader/attempts", opts));
        if (id !== latest.current) return;
        setItems((prev) => (opts.cursor ? [...(prev ?? []), ...page.items] : page.items));
        setCursor(page.cursor);
      } catch (e) {
        if (id === latest.current) setError(messageOf(e));
      } finally {
        if (id === latest.current) setLoading(false);
      }
    },
    [api],
  );

  useEffect(() => {
    void load({ status });
  }, [load, status]);

  const setStatus = (value: string) => {
    const next = new URLSearchParams(params);
    if (value) next.set("status", value);
    else next.delete("status");
    setParams(next, { replace: true });
  };

  return (
    <section aria-label="すべての提出">
      <div className="toolbar">
        <label className="inline">
          状態
          <select value={status} onChange={(e) => setStatus(e.target.value)}>
            <option value="">すべて</option>
            {GRADABLE_STATUSES.map((s) => (
              <option key={s} value={s}>
                {ADMIN_STATUS_LABELS[s]}
              </option>
            ))}
          </select>
        </label>
      </div>
      <p className="muted">
        提出済みのすべての受験です。担当していない受験も、回答と、確定した評価を見られます（評価はできません）。
      </p>
      {error && (
        <p role="alert" className="error">
          {error}
        </p>
      )}
      {!items && !error && <p>読み込み中…</p>}
      {items?.length === 0 && <p>該当する受験はありません。</p>}
      {items && items.length > 0 && (
        <table className="list" aria-label="すべての提出">
          <thead>
            <tr>
              <th>候補者</th>
              <th>課題</th>
              <th>状態</th>
              <th>提出日時</th>
              <th>自分の採点</th>
            </tr>
          </thead>
          <tbody>
            {items.map((a) => (
              <tr key={a.attemptId}>
                <td>
                  <Link to={`/grader/${a.attemptId}`}>{a.candidateName}</Link>
                </td>
                <td>{a.examTitle}</td>
                <td>
                  <AdminStatusBadge status={a.status} />
                </td>
                <td>{a.submittedAt ? formatJst(a.submittedAt) : ""}</td>
                <td>
                  {a.assignmentStatus ? (
                    <AssignmentBadge status={a.assignmentStatus} />
                  ) : (
                    <span className="muted">担当外</span>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {cursor && (
        <p>
          <button
            type="button"
            className="secondary"
            disabled={loading}
            onClick={() => void load({ status, cursor })}
          >
            {loading ? "読み込み中…" : "さらに読み込む"}
          </button>
        </p>
      )}
    </section>
  );
}
