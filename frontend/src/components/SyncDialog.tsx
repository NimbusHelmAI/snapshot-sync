/**
 * SyncDialog
 *
 * Sends the selected local snapshots of one config to the backup disk (NHA-93).
 *
 * Flow: the dialog previews the batch first (the API checks which snapshots exist
 * locally and are not on the backup disk yet, and queues nothing). Submitting
 * queues the batch, oldest first, for the host. The host's root worker hands it to
 * btrfs_snapshot_sync.sh, which checks every snapshot again, sends it, and verifies
 * it by its Received UUID. The dialog polls and shows the batch (sent, sending,
 * waiting), the bytes so far, the rate and the elapsed time, then the result, with
 * the sync report one click away.
 *
 * Opened with `requestId` instead of a batch, it watches a sync that is already
 * queued or running (one started earlier, before the dialog was closed or the page
 * reloaded).
 *
 * btrfs send cannot resume: a transfer that stops partway starts again from zero.
 * Closing the dialog only stops watching; the sync keeps running on the host.
 */

import React, { useEffect, useRef, useState } from 'react';
import {
  previewSync,
  requestSync,
  loadSyncResult,
  loadSyncReport,
  formatSize,
  type SyncPlan,
  type SyncReport,
  type SyncResult,
} from '../utils/snapshotApi';
import styles from './DeleteDialog.module.css';
import own from './SyncDialog.module.css';

const POLL_MS = 2000;
/** How long a request may sit unpicked before the dialog says the host is not running it. */
const PENDING_LIMIT_MS = 60_000;

export interface SyncDialogProps {
  /** The batch to preview and send. Unused when `requestId` is given. */
  config?: string;
  ids?: string[];
  /** Watch this already-queued sync instead of starting a new one. */
  requestId?: string;
  backupLabel: string;
  backupPath: string;
  /** Drops snapshots from the page's selection (used by "Deselect refused"). */
  onDeselect?: (ids: string[]) => void;
  onClose: () => void;
  /** Called once with the final result, so the caller can reload and deselect. */
  onDone: (result: SyncResult) => void;
}

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));
const FINAL = new Set(['done', 'partial', 'refused', 'failed']);

/**
 * Rough time left for a full send, in seconds: the bytes still to send at the
 * average rate since this snapshot started. Null until a minute has passed (the
 * rate is too jumpy before that), for an incremental (its size is not known in
 * advance), or once the estimate is reached.
 */
function timeLeftSeconds(
  estimatedBytes: number | null | undefined,
  bytesSent: number | null | undefined,
  snapshotSeconds: number | null,
): number | null {
  if (!estimatedBytes || bytesSent == null || snapshotSeconds === null) return null;
  if (snapshotSeconds < 60 || bytesSent <= 0 || bytesSent >= estimatedBytes) return null;
  const rate = bytesSent / snapshotSeconds;
  return (estimatedBytes - bytesSent) / rate;
}

/** A rough duration for "about … left": "about 1 h 7 min", "about 12 min", "under a minute". */
function formatRough(totalSeconds: number): string {
  const min = Math.round(totalSeconds / 60);
  if (min < 1) return 'under a minute';
  if (min < 60) return `about ${min} min`;
  const h = Math.floor(min / 60);
  const m = min % 60;
  return m === 0 ? `about ${h} h` : `about ${h} h ${m} min`;
}

/** 75 → "1m 15s". */
function formatDuration(totalSeconds: number): string {
  const s = Math.max(0, Math.round(totalSeconds));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  if (h > 0) return `${h}h ${m}m`;
  if (m > 0) return `${m}m ${sec}s`;
  return `${sec}s`;
}

export const SyncDialog: React.FC<SyncDialogProps> = ({
  config: initialConfig,
  ids: initialIds,
  requestId: watchId,
  backupLabel,
  backupPath,
  onDeselect,
  onClose,
  onDone,
}) => {
  const [plan, setPlan] = useState<SyncPlan | null>(null);
  const [planError, setPlanError] = useState<string | null>(null);
  const [requestId, setRequestId] = useState<string | null>(watchId ?? null);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [state, setState] = useState<SyncResult | null>(watchId ? { status: 'pending' } : null);
  const [report, setReport] = useState<SyncReport | null>(null);
  const [reportOpen, setReportOpen] = useState(false);
  const [reportError, setReportError] = useState<string | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const onDoneRef = useRef(onDone);
  onDoneRef.current = onDone;
  const dialogRef = useRef<HTMLDivElement>(null);

  const config = state?.config ?? initialConfig ?? '';
  const ids = state?.ids ?? initialIds ?? [];

  // Preview the batch once, when the dialog opens for a new sync.
  useEffect(() => {
    if (watchId || !initialConfig || !initialIds) return;
    let alive = true;
    previewSync(initialConfig, initialIds, backupPath)
      .then((p) => alive && setPlan(p))
      .catch((error) => alive && setPlanError(errorText(error)));
    return () => {
      alive = false;
    };
    // The preview is for the batch the dialog was opened with.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Poll the host after the request is queued, until it reports a final status.
  useEffect(() => {
    if (!requestId) return;
    let alive = true;
    let timeout: ReturnType<typeof setTimeout> | undefined;
    const queuedAt = Date.now();

    const poll = async () => {
      try {
        const found = await loadSyncResult(requestId);
        if (!alive) return;
        setState(found);
        if (FINAL.has(found.status)) {
          onDoneRef.current(found);
          return;
        }
        if (found.status === 'pending' && Date.now() - queuedAt > PENDING_LIMIT_MS) {
          setSubmitError(
            'The host has not started this sync. Check that snapshot-sync.path is active on the host; ' +
              'the request stays queued and runs once it is.'
          );
        }
      } catch (error) {
        if (!alive) return;
        setSubmitError(errorText(error));
        return;
      }
      timeout = setTimeout(poll, POLL_MS);
    };
    timeout = setTimeout(poll, 300);
    return () => {
      alive = false;
      if (timeout) clearTimeout(timeout);
    };
  }, [requestId]);

  const queued = requestId !== null;
  const finished = state !== null && FINAL.has(state.status);
  const running = queued && !finished;

  // A one-second clock for the elapsed time and the rate, only while a sync runs.
  useEffect(() => {
    if (!running) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [running]);

  const hasRefused = (plan?.refused.length ?? 0) > 0;
  const canSubmit = !!plan && !plan.busy && !hasRefused && plan.allowed.length > 0 && !queued;

  // Focus moves into the dialog, Tab stays inside it, and Escape closes it.
  useEffect(() => {
    const dialog = dialogRef.current;
    dialog?.focus();
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        onClose();
        return;
      }
      if (event.key !== 'Tab' || !dialog) return;
      const items = Array.from(dialog.querySelectorAll<HTMLElement>('button:not([disabled])'));
      if (items.length === 0) {
        event.preventDefault();
        return;
      }
      const first = items[0];
      const last = items[items.length - 1];
      const active = document.activeElement;
      const inside = active instanceof Node && dialog.contains(active) && active !== dialog;
      if (event.shiftKey) {
        if (!inside || active === first) {
          event.preventDefault();
          last.focus();
        }
      } else if (!inside || active === last) {
        event.preventDefault();
        first.focus();
      }
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [onClose]);

  const submit = async () => {
    if (!plan || !initialConfig) return;
    setSubmitError(null);
    try {
      // Submit exactly the batch the preview showed.
      setRequestId(await requestSync(initialConfig, plan.allowed, backupPath));
      setState({ status: 'pending' });
    } catch (error) {
      setSubmitError(errorText(error));
    }
  };

  const toggleReport = async () => {
    if (reportOpen) {
      setReportOpen(false);
      return;
    }
    setReportOpen(true);
    if (report || !requestId) return;
    setReportError(null);
    try {
      setReport(await loadSyncReport(requestId));
    } catch (error) {
      setReportError(errorText(error));
    }
  };

  // ---- progress figures
  const progress = state?.status === 'running' ? state.progress ?? null : null;
  const total = progress?.total ?? ids.length;
  const index = progress?.index ?? 0; // 1-based; 0 = not started on a snapshot yet
  const percent =
    progress && progress.estimatedBytes && progress.bytesSent !== null
      ? Math.min(100, Math.round((progress.bytesSent / progress.estimatedBytes) * 100))
      : null;
  const snapshotSeconds = progress?.startedAt ? now / 1000 - progress.startedAt : null;
  const rate =
    progress && progress.bytesSent !== null && snapshotSeconds && snapshotSeconds > 2
      ? progress.bytesSent / snapshotSeconds
      : null;
  const secondsLeft =
    progress?.mode === 'full'
      ? timeLeftSeconds(progress.estimatedBytes, progress.bytesSent, snapshotSeconds)
      : null;
  const startedMs = state?.startedAt ? Date.parse(state.startedAt) : NaN;
  const elapsed = Number.isFinite(startedMs) ? (now - startedMs) / 1000 : null;
  const finishedSeconds =
    finished && state?.finishedAt && Number.isFinite(startedMs)
      ? (Date.parse(state.finishedAt) - startedMs) / 1000
      : null;

  const stepOf = (position: number) =>
    position < index ? 'done' : position === index ? 'now' : 'wait';

  return (
    <div className={styles.overlay} role="presentation">
      <div
        ref={dialogRef}
        tabIndex={-1}
        className={styles.dialog}
        role="dialog"
        aria-modal="true"
        aria-labelledby="sync-dialog-title"
      >
        <div className={styles.header}>
          <h2 id="sync-dialog-title">Sync to backup disk: {backupLabel}</h2>
          <button className={styles.close} onClick={onClose} aria-label="Close">
            ×
          </button>
        </div>

        <div className={styles.body}>
          <p className={styles.note}>
            Config <strong>{config || '…'}</strong>, {ids.length} snapshot{ids.length === 1 ? '' : 's'}.
            Snapshots are copied to the backup disk. The local disk is not changed.
          </p>

          {!queued && !plan && !planError && <p>Checking the selection…</p>}
          {planError && <p className={styles.error}>{planError}</p>}

          {plan && !queued && (
            <>
              {plan.busy && (
                <p className={styles.warn}>Another sync is queued or running. Wait for it to finish.</p>
              )}
              {plan.allowed.length > 0 ? (
                <section>
                  <h3>Will send ({plan.allowed.length}), oldest first</h3>
                  <p className={styles.ids}>{plan.allowed.join(', ')}</p>
                  <p className={styles.note}>
                    Each snapshot goes as an incremental when a shared parent exists on both disks, and in
                    full otherwise. A transfer that stops partway cannot resume and starts again from zero.
                  </p>
                </section>
              ) : (
                <p className={styles.warn}>
                  {((plan.skipped?.length ?? 0) > 0 || (plan.gone?.length ?? 0) > 0) && !hasRefused
                    ? 'Nothing to send: the selection is already on the backup disk or no longer on the local disk.'
                    : 'Nothing in the selection can be sent.'}
                </p>
              )}
              {plan.skipped && plan.skipped.length > 0 && (
                <section>
                  <h3>Already on the backup ({plan.skipped.length}), skipped</h3>
                  <p className={styles.ids}>{plan.skipped.join(', ')}</p>
                </section>
              )}
              {plan.gone && plan.gone.length > 0 && (
                <section>
                  <h3>No longer on the local disk ({plan.gone.length}), skipped</h3>
                  <p className={styles.ids}>{plan.gone.join(', ')}</p>
                  <p className={styles.note}>
                    Removed after the list was read, most likely by snapper&apos;s cleanup. Nothing to send;
                    the next snapshot is sent on top of the one before it.
                  </p>
                </section>
              )}
              {hasRefused && (
                <section>
                  <h3>Not sent ({plan.refused.length})</h3>
                  <ul className={styles.refused}>
                    {plan.refused.map((r) => (
                      <li key={r.id}>
                        <strong>{r.id}</strong>: {r.reason}
                      </li>
                    ))}
                  </ul>
                  {plan.allowed.length > 0 ? (
                    <button
                      className={styles.secondary}
                      onClick={() => {
                        onDeselect?.(plan.refused.map((r) => r.id));
                        setPlan({ ...plan, refused: [] });
                      }}
                    >
                      Deselect these and send the other {plan.allowed.length}
                    </button>
                  ) : (
                    <p className={styles.note}>Nothing else in the selection can be sent.</p>
                  )}
                </section>
              )}
            </>
          )}

          {running && (
            <section className={own.progress} aria-live="polite">
              {state?.status === 'pending' && <p>Queued. Waiting for the host to start the sync…</p>}
              {state?.status === 'running' && !progress && <p>Running. Checking the snapshots before sending…</p>}
              {progress && (
                <>
                  <p>
                    Sending <strong>{progress.id}</strong>: snapshot {index} of {total},{' '}
                    {progress.mode === 'full' ? 'full send' : 'incremental'}
                  </p>
                  <div className={own.bar}>
                    {percent !== null ? (
                      <div className={own.barFill} style={{ width: `${percent}%` }} />
                    ) : (
                      <div className={own.barUnknown} />
                    )}
                  </div>
                  <div className={own.stats}>
                    <span>
                      {progress.bytesSent !== null ? formatSize(progress.bytesSent) : 'bytes unknown (pv missing)'}
                      {progress.estimatedBytes ? ` of about ${formatSize(progress.estimatedBytes)}` : ''}
                      {percent !== null ? ` (${percent}%)` : ''}
                    </span>
                    {rate !== null && <span>{formatSize(rate)}/s</span>}
                    {snapshotSeconds !== null && <span>this snapshot {formatDuration(snapshotSeconds)}</span>}
                    {progress.mode === 'full' && progress.estimatedBytes ? (
                      <span title="Bytes still to send at the average rate since this snapshot started; a rough guide">
                        <strong>
                          {secondsLeft !== null
                            ? `${formatRough(secondsLeft)} left`
                            : percent !== null && percent >= 100
                              ? 'finishing…'
                              : 'time left: in a minute'}
                        </strong>
                        {total > 1 && secondsLeft !== null ? ' for this snapshot' : ''}
                      </span>
                    ) : (
                      progress.mode && <span>time left unknown</span>
                    )}
                  </div>
                  {progress.mode !== 'full' && (
                    <p className={styles.note}>An incremental's size is not known in advance, so there is no percentage.</p>
                  )}
                </>
              )}
              {ids.length > 1 && (
                <ul className={own.steps}>
                  {ids.map((id, i) => {
                    const step = progress ? stepOf(i + 1) : 'wait';
                    return (
                      <li
                        key={id}
                        className={step === 'done' ? own.stepDone : step === 'now' ? own.stepNow : own.stepWait}
                      >
                        {step === 'done' ? '✓' : step === 'now' ? '▶' : '·'} {id}
                      </li>
                    );
                  })}
                </ul>
              )}
              <div className={own.stats}>
                {elapsed !== null && <span>elapsed {formatDuration(elapsed)}</span>}
                <span>Closing this dialog does not stop the sync; it keeps running on the host.</span>
              </div>
            </section>
          )}

          {submitError && <p className={styles.error}>{submitError}</p>}

          {finished && state && (
            <section>
              <h3>
                Result: {state.status}
                {finishedSeconds !== null ? ` in ${formatDuration(finishedSeconds)}` : ''}
              </h3>
              {state.results && state.results.length > 0 && (
                <table className={own.results}>
                  <thead>
                    <tr>
                      <th>Snapshot</th>
                      <th>Outcome</th>
                      <th>Send</th>
                      <th>Time</th>
                    </tr>
                  </thead>
                  <tbody>
                    {state.results.map((r) => (
                      <tr key={r.id}>
                        <td>{r.id}</td>
                        <td>{r.status === 'ok' ? '✓ verified' : r.status}</td>
                        <td>{r.mode}</td>
                        <td>{formatDuration(r.seconds)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
              {state.error && <p className={styles.error}>{state.error}</p>}

              {reportOpen && (
                <div>
                  {!report && !reportError && <p>Loading the report…</p>}
                  {reportError && <p className={styles.error}>{reportError}</p>}
                  {report && (
                    <>
                      {report.reportPath && (
                        <p className={styles.note}>
                          <code>{report.reportPath}</code>
                        </p>
                      )}
                      {report.report !== null ? (
                        <pre className={own.report}>{report.report}</pre>
                      ) : (
                        <p className={styles.warn}>No report: {report.reportError}</p>
                      )}
                      {report.log && (state.status !== 'done' || report.report === null) && (
                        <>
                          <h3>Run log (last lines)</h3>
                          <pre className={own.report}>{report.log}</pre>
                        </>
                      )}
                    </>
                  )}
                </div>
              )}
            </section>
          )}
        </div>

        <div className={styles.footer}>
          {finished && (
            <button className={styles.secondary} onClick={toggleReport}>
              {reportOpen ? 'Hide report' : 'View report'}
            </button>
          )}
          <button className={styles.secondary} onClick={onClose}>
            {finished ? 'Close' : running ? 'Close (keeps running)' : 'Cancel'}
          </button>
          {!queued && (
            <button className={styles.primary} onClick={submit} disabled={!canSubmit}>
              {plan ? `Send ${plan.allowed.length}` : 'Send'}
            </button>
          )}
        </div>
      </div>
    </div>
  );
};
