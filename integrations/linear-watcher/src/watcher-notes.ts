import { addComment, setIssueStatus } from './linear.js';

/**
 * The caller contract for a refusal: `runDoubaoCard()` returns a reason and never writes to Linear (§4.1 — no
 * Linear call happens inside a lock), so somebody outside has to decide which refusals the card itself must
 * hear about. That decision is here, and it is deliberately narrow:
 *
 *  - `PROGRESS_UNREPORTED` — the run moved the conversation but proved no delivery. The card gets the
 *    `CHECK-PROGRESS` the design asks for, once per code, because the same note every five minutes is noise.
 *  - `PREEMPTED_ESCALATE` — twice preempted. §4.3.1 step 3: one escalation comment and
 *    `AssigneeHaveFeedback`, so a human owns the conversation instead of a third collision.
 *  - `PENDING_OVERDUE` / `UNVERIFIED` — the evidence chain stopped. One note, no status move: this is
 *    "waiting for a human read", not "rejected".
 *  - `DEFERRED_CAP` — the card was deferred by the dispatcher on several consecutive ticks (§3.7). One note
 *    at the cap, then silence for another three ticks.
 *  - `CONTEXT_EXTERNAL_ACTIVITY` — the conversation moved between our runs (§2.4.1). The work is still ours,
 *    but whoever reads the card should know the context is shared with a human.
 *
 * Everything else (registry defects, host mismatch, scope conflicts, session missing) is operator-facing and
 * stays in the log: a card comment would not change what happens next.
 */
const NOTE_CODES = ['PROGRESS_UNREPORTED', 'PREEMPTED_ESCALATE', 'PENDING_OVERDUE', 'UNVERIFIED', 'DEFERRED_CAP', 'CONTEXT_EXTERNAL_ACTIVITY'] as const;

/** The same code is not re-posted inside this window; a changed code always posts. */
export const NOTE_REPEAT_WINDOW_MS = 6 * 60 * 60_000;

export interface NoteMemory { notes?: Record<string, Record<string, string>> }

export interface NoteOptions {
  dryRun: boolean;
  now?: number;
  /** Mutated so the next tick can tell "already said" from "new fact". */
  memory?: NoteMemory;
}

function codeOf(reason: string): string | null {
  const code = /^([A-Z][A-Z_]*):/.exec(reason)?.[1] ?? null;
  return code !== null && (NOTE_CODES as readonly string[]).includes(code) ? code : null;
}

function bodyFor(code: string, reason: string): string {
  const detail = reason.replace(/^[A-Z_]+:\s*/, '');
  switch (code) {
    case 'PROGRESS_UNREPORTED':
      return `**[CHECK-PROGRESS]** 上一次 run 令對話有新動靜（\`updated_at\` 已過 baseline），但冇交付紀錄可以證明 brief 送到。\n\n所以呢張卡**唔會自動重派**：同一份 brief 再派一次，等於為已經有輸出嘅工作開第二次 run。\n\n請人手確認卡上實際進度，然後決定：\n- 已完成 → 直接改狀態／收卡，唔需要再派；\n- 未完成 → 改一次 brief 或開新 session，再交返 watcher。\n\n_evidence: ${detail}_`;
    case 'PREEMPTED_ESCALATE':
      return `**[ESCALATE]** 呢張卡連續兩次被搶佔（preempted）：同一個 session 被第二個 writer（App、終端或者同帳號另一個進程）接手，兩次都冇交付。\n\n已經停止自動重派，卡交返人手。\n\n下一步由人決定：\n- 確認 App 內嗰條對話係邊個喺用；\n- 或者開一個新 session（清 registry 記錄）再派。\n\n_evidence: ${detail}_`;
    case 'DEFERRED_CAP':
      return `**[DEFERRED]** 呢張卡連續幾班都被延後，唔係壞，但一直排唔到：

\`${detail}\`\n\n通常係同一個 workspace 仲有 run 未完成，或者 session 被佔用。等前面完成就會自動派，唔需要重複叫人。

_evidence: ${detail}_`;
    case 'CONTEXT_EXTERNAL_ACTIVITY':
      return `**[CONTEXT]** 兩次 run 之間，呢條對話嘅 \`updated_at\` 由外面推前過（可能係 App 或者終端有人用咗同一個 session）。

呢次派工照做，但上文可能夾雜人手操作。如果見到進度同卡上描述唔一致，以卡為準。

_evidence: ${detail}_`;
    case 'PENDING_OVERDUE':
      return `**[BLOCKED]** 上一次 dispatch 落咗 intent，但喺 timeout 之內冇回報 session id，即係「可能已經跑咗」同「可能乜都冇做」分唔開。\n\n盲重試會為同一張卡開第二條對話，所以停低等人確認。\n\n_evidence: ${detail}_`;
    default:
      return `**[UNVERIFIED]** 上一次 run 嘅結果證明唔到，證據鏈停咗喺呢一步：\n\n\`${detail}\`\n\n卡暫時唔會再派；請確認實際狀態（或者跑 \`adpc doctor\`）之後再放行。`;
  }
}

export async function postProgressNote(cwd: string, identifier: string, reason: string, options: NoteOptions): Promise<boolean> {
  const code = codeOf(reason);
  if (code === null) return false;
  const now = options.now ?? Date.now();
  const memory = options.memory;
  // Per code, not one slot per card: two codes taking turns would otherwise re-post on every flip.
  const stamps = memory?.notes?.[identifier] ?? {};
  const last = stamps[code];
  if (last !== undefined && now - Date.parse(last) < NOTE_REPEAT_WINDOW_MS) return false;

  await addComment(cwd, identifier, bodyFor(code, reason), options.dryRun);
  // Record the comment before touching the status: if the status move fails, the fact has already been
  // told to the card, and re-posting the same comment every tick would be worse than a quiet retry below.
  if (memory && options.dryRun !== true) memory.notes = { ...(memory.notes ?? {}), [identifier]: { ...stamps, [code]: new Date(now).toISOString() } };
  if (code === 'PREEMPTED_ESCALATE') {
    // §4.3.1 step 3: the status move is the part a human notices without reading comments.
    try { await setIssueStatus(cwd, identifier, 'AssigneeHaveFeedback', options.dryRun); }
    catch (error) { console.error(`linear-watcher: ESCALATE_STATUS_FAILED ${identifier} — ${error instanceof Error ? error.message : String(error)}; the comment is already posted`); }
  }
  return true;
}
