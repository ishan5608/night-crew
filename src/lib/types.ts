export type ItemKind = 'security' | 'hotspot' | 'bug' | 'complexity' | 'coverage' | 'smell';

export type ItemState =
  | 'QUEUED' | 'PLANNED' | 'BRANCHED' | 'FIXED' | 'TESTED'
  | 'PR_OPEN' | 'GATE_PASSED' | 'MERGED' | 'VERIFIED'
  | 'REWORK' | 'SKIPPED' | 'NEEDS_PERSON';

export const FINAL_STATES: ItemState[] = ['VERIFIED', 'SKIPPED', 'NEEDS_PERSON'];
// MERGED is final for work purposes (never touched again) but can still become VERIFIED.

/** One SonarQube finding of an item. */
export interface Finding {
  key: string;
  line?: number;
  message?: string;
}

export interface WorkItem {
  id: string;                    // 'NC-014'
  kind: ItemKind;
  title: string;                 // short, human readable
  sonarKeys: string[];           // issue or hotspot keys (1 to 3); empty for coverage items
  /** Each open finding with its own line and message; absent on coverage items and on items stored before this field. */
  findings?: Finding[];
  leftoverFrom?: string;         // the MERGED item whose fix left these findings open
  retryOf?: string;              // the SKIPPED or NEEDS_PERSON item a person requeued as this one
  rule?: string;                 // 'python:S3776'
  severity?: string;             // as SonarQube reports it
  message?: string;              // SonarQube's message for the first key
  file: string;                  // path relative to the target repo root
  lines?: [number, number];
  coverageBefore?: number;       // coverage items: percent at queue time
  priority: number;              // lower runs first
  state: ItemState;
  attempts: number;              // Tirion fix attempts used (section 10 caps it)
  branch?: string;               // 'nightcrew/NC-014'
  prNumber?: number;
  prUrl?: string;
  mergeSha?: string;             // the PR's merge commit on main (from gh)
  mergedAt?: string;             // when GitHub merged the PR (from gh; more exact than the history time after a restart)
  reworkBaseSha?: string;        // branch head when a gate failure sent it to REWORK
  tirionSessionIds: string[];
  costUsd: number;               // Tirion + model spend on this item
  modelCalls?: number;           // Omega model calls (Planner, Verifier) for this item; absent means 0
  tokens?: number;               // tokens those calls used; absent means 0
  lastFailure?: string;          // short reason, fed back to the Builder on retry
  skipReason?: string;
  needsPersonReason?: string;
  /** The Gatekeeper decided on NEEDS_PERSON; saved before it closes the PR, so a restart finishes that decision. */
  personDecides?: boolean;
  omegaRunIds: string[];
  createdAt: string;
  /** When the crew last re-read the item's findings from SonarQube after a merge to its file. */
  refreshedAt?: string;
  updatedAt: string;
  history: { ts: string; from: ItemState; to: ItemState; note?: string }[];
}

export interface CrewState {
  runId: string;                 // 'YYYY-MM-DD-HHmm' of the run's start, local time
  startedAt: string;
  endedAt?: string;              // absent means the run is unfinished and must resume
  lastHeartbeat?: string;
  currentItemId?: string;
  childPid?: number;             // running Tirion or test process, so a restart can stop a leftover
  restarts: number;
  budgetSpentUsd: number;
  modelCallsUsed?: number;       // Omega model calls this run (free-tier Gemini costs $0, so calls are the cap); absent means 0
  reporterCallsUsed?: number;    // of those, Reporter calls (capped by maxReporterCalls); absent means 0
  consecutiveFailures: number;
  nextItemNumber: number;
}

export interface Brief {
  itemId: string;
  title: string;
  rule?: string;
  ruleSummary?: string;
  file: string;
  lines?: [number, number];
  /** Set when the item has more than one finding: the brief lists each. */
  findings?: Finding[];
  do: string;
  dont: string[];
  doneWhen: string;
  allowedFiles: string[];        // paths or globs the change may touch
  previousFailure?: string;
  /** The line budget stated in the brief (config `maxChangedLines`). */
  maxChangedLines?: number;
}

export interface LogEvent {
  ts: string;
  run: string;
  agent: 'crew' | 'scout' | 'planner' | 'builder' | 'gatekeeper' | 'reporter';
  event: string;                 // section 8.1
  item?: string;
  attempt?: number;
  msg: string;                   // one plain sentence; also used for run.log
  data?: Record<string, unknown>;
}

export interface MetricsSnapshot {
  ts: string;
  openIssues: number;
  bugs: number;
  vulnerabilities: number;
  codeSmells: number;
  hotspotsToReview: number;
  coverage: number | null;
  qualityGate: 'OK' | 'ERROR' | 'NONE';
  merged: number;
  skipped: number;
  needsPerson: number;
  queued: number;
}
