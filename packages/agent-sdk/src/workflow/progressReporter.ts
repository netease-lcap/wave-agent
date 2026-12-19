import type {
  WorkflowPhaseState,
  WorkflowMeta,
  WorkflowProgressEvent,
} from "./types.js";

/**
 * Returned by `agentStarted()` so the caller can report the agent's completion
 * or failure against the phase it was STARTED in. Concurrent agents routinely
 * outlive a `phase()` switch (`parallel()` / `pipeline()` stages, or a script
 * that flips phases while agents are in flight), so "the phase that is current
 * now" is not the phase an agent belongs to.
 */
export interface AgentStartHandle {
  /** Reporter-assigned agent index, used for the progress events. */
  agentIndex: number;
  /** Index of the phase the agent belongs to; -1 when no phase was active. */
  phaseIndex: number;
}

/**
 * Internal phase record. `elapsed` is the time accumulated over finished
 * visits, `activeSince` is when the current visit began (`null` while this
 * phase is not the current one). `startTime` mirrors the last entry time so
 * the public snapshot stays a plain `WorkflowPhaseState`.
 */
interface PhaseRecord extends WorkflowPhaseState {
  activeSince: number | null;
}

export class ProgressReporter {
  private phases: PhaseRecord[] = [];
  private currentPhaseIndex = -1;
  /** Phase each started agent belongs to, keyed by reporter agent index. */
  private agentPhases = new Map<number, number>();
  private agentCounter = 0;
  /**
   * Run-level token tally, kept apart from the per-phase sums: a script that
   * never calls `phase()` and declares no `meta.phases` has no active phase at
   * all (`currentPhaseIndex === -1`), and its spend still belongs in the run's
   * total — the completion notification's `&lt;subagent_tokens&gt;` and the size
   * warning both read this number.
   */
  private tokenCounter = 0;
  /**
   * Agent slots the script has declared but not necessarily started yet.
   *
   * `parallel()` / `pipeline()` know their full width the moment they are
   * called, which is what lets the size warning fire before a wide run has
   * actually spent anything. Claude Code derives the same axis from the
   * `workflow_agent` entries it has recorded, including ones still queued.
   * Accumulated across calls: a second `parallel()` declares more slots on top
   * of the first, exactly like a second batch of recorded entries.
   */
  private scheduledCounter = 0;
  private listeners: Array<(event: WorkflowProgressEvent) => void> = [];
  private runId: string;

  constructor(
    private meta: WorkflowMeta,
    runId?: string,
  ) {
    this.runId = runId || "";
    // Pre-initialize phases from meta so they appear even if the script
    // doesn't call phase() explicitly
    if (meta.phases?.length) {
      const now = Date.now();
      for (const [i, p] of meta.phases.entries()) {
        this.phases.push({
          title: p.title,
          agentCount: 0,
          tokens: 0,
          elapsed: 0,
          // Only the default phase is running from construction; a pre-declared
          // phase starts its clock when it is actually entered.
          startTime: i === 0 ? now : 0,
          activeSince: i === 0 ? now : null,
        });
      }
      // Default to the first phase so agentStarted/agentCompleted
      // track into it even without an explicit phase() call
      this.currentPhaseIndex = 0;
    }
  }

  setPhase(title: string): void {
    // Emit phase_completed for the previous phase
    if (this.currentPhaseIndex >= 0) {
      const previousIndex = this.currentPhaseIndex;
      this.leaveCurrentPhase();
      this.emit({
        type: "phase_completed",
        phaseIndex: previousIndex,
      });
    }

    const index = this.resolvePhaseIndex(title);
    this.enterPhase(index);

    this.emit({
      type: "phase_started",
      phaseIndex: index,
    });
  }

  agentStarted(phaseTitle?: string): AgentStartHandle {
    const agentIndex = this.agentCounter++;
    // An explicit `opts.phase` assigns this agent to that phase without making
    // it the current phase for everyone else — a concurrent fan-out may be
    // spread across several groups.
    const phaseIndex =
      phaseTitle !== undefined
        ? this.resolvePhaseIndex(phaseTitle)
        : this.currentPhaseIndex;
    const phase = this.phases[phaseIndex];
    if (phase) phase.agentCount++;
    this.agentPhases.set(agentIndex, phaseIndex);
    const handle: AgentStartHandle = { agentIndex, phaseIndex };
    this.emit({
      type: "agent_started",
      phaseIndex,
      agentIndex,
    });
    return handle;
  }

  agentCompleted(tokens: number, started?: AgentStartHandle): void {
    this.tokenCounter += tokens;
    const phaseIndex = started?.phaseIndex ?? this.currentPhaseIndex;
    const phase = this.phases[phaseIndex];
    if (phase) phase.tokens += tokens;
    // No elapsed bookkeeping here: a phase stays open while its agents run, and
    // concurrent completions from another phase must not settle this one.
    this.emit({
      type: "agent_completed",
      phaseIndex,
      agentIndex: started?.agentIndex ?? this.agentCounter - 1,
    });
  }

  agentFailed(agentIndex: number, started?: AgentStartHandle): void {
    const phaseIndex =
      started?.phaseIndex ??
      this.agentPhases.get(agentIndex) ??
      this.currentPhaseIndex;
    this.emit({
      type: "agent_failed",
      phaseIndex,
      agentIndex: started?.agentIndex ?? agentIndex,
    });
  }

  /**
   * Settle the phase that is still open when the run ends early — a stop, an
   * abort, or a script throwing mid-agent. `setPhase` is otherwise the only
   * place that folds a visit's time into `elapsed`; a run stopped while its
   * agents were in flight snapshotted the phase it was actually in as `0ms`
   * (the phase's tokens stay at what finished agents reported: an interrupted
   * agent never reports its spend, so there is nothing to add).
   */
  finalize(): void {
    if (this.currentPhaseIndex >= 0) this.leaveCurrentPhase();
  }

  /** Fold the current visit into the phase's accumulated `elapsed`. */
  private leaveCurrentPhase(): void {
    const phase = this.phases[this.currentPhaseIndex];
    if (!phase || phase.activeSince === null) return;
    phase.elapsed += Math.max(0, Date.now() - phase.activeSince);
    phase.activeSince = null;
  }

  /** Start a visit of the phase at `index`, resetting its clock. */
  private enterPhase(index: number): void {
    const phase = this.phases[index];
    if (!phase) return;
    const now = Date.now();
    phase.startTime = now;
    phase.activeSince = now;
    this.currentPhaseIndex = index;
  }

  /**
   * Index of the phase with this title, appending one when the title is new.
   * Used by `setPhase()` (which also makes it current) and by an explicit
   * `agentStarted(title)` (which must NOT switch the current phase).
   */
  private resolvePhaseIndex(title: string): number {
    const existing = this.phases.findIndex((p) => p.title === title);
    if (existing >= 0) return existing;
    this.phases.push({
      title,
      agentCount: 0,
      tokens: 0,
      elapsed: 0,
      startTime: 0,
      activeSince: null,
    });
    return this.phases.length - 1;
  }

  /** Accumulated elapsed plus the still-running visit's time, if any. */
  private phaseElapsed(phase: PhaseRecord, now: number): number {
    return (
      phase.elapsed +
      (phase.activeSince !== null ? Math.max(0, now - phase.activeSince) : 0)
    );
  }

  formatSummary(): string {
    const phaseInfo =
      this.currentPhaseIndex >= 0
        ? `Phase ${this.currentPhaseIndex + 1}/${this.phases.length}: ${this.phases[this.currentPhaseIndex].title}`
        : "Initializing";
    const now = Date.now();
    const elapsed = this.phases.reduce(
      (sum, p) => sum + this.phaseElapsed(p, now),
      0,
    );
    return `${phaseInfo} | ${this.agentCounter} agents | ${(this.tokenCounter / 1000).toFixed(1)}k tokens | ${Math.round(elapsed / 1000)}s`;
  }

  getPhaseStates(): WorkflowPhaseState[] {
    const now = Date.now();
    return this.phases.map((phase) => ({
      title: phase.title,
      agentCount: phase.agentCount,
      tokens: phase.tokens,
      elapsed: this.phaseElapsed(phase, now),
      startTime: phase.startTime,
    }));
  }

  /**
   * Title of the phase an `agent()` call starting right now belongs to —
   * `undefined` before any phase was declared (a script that never calls
   * `phase()` and whose `meta` declares none). The agent list uses it as the
   * default for `opts.phase`, so an agent started inside `phase("设计")` is
   * filed under it without the script repeating the title.
   */
  getCurrentPhaseTitle(): string | undefined {
    if (this.currentPhaseIndex < 0) return undefined;
    return this.phases[this.currentPhaseIndex]?.title;
  }

  get totalAgents(): number {
    return this.agentCounter;
  }

  get totalTokens(): number {
    return this.tokenCounter;
  }

  /**
   * Record that the script has just declared `count` more agent slots
   * (`parallel()` / `pipeline()` at their entry, before any of them starts).
   */
  noteScheduledAgents(count: number): void {
    if (count > 0) this.scheduledCounter += count;
  }

  /**
   * Slots known so far, never below the number of agents already started: a
   * script that only calls `agent()` in a loop declares nothing, and there the
   * started count is the best estimate available.
   */
  get scheduledAgents(): number {
    return Math.max(this.scheduledCounter, this.agentCounter);
  }

  onEvent(listener: (event: WorkflowProgressEvent) => void): void {
    this.listeners.push(listener);
  }

  private emit(
    event: Omit<WorkflowProgressEvent, "runId" | "timestamp">,
  ): void {
    const fullEvent: WorkflowProgressEvent = {
      ...event,
      runId: this.runId,
      timestamp: Date.now(),
    };
    for (const listener of this.listeners) {
      try {
        listener(fullEvent);
      } catch {
        // Swallow listener errors
      }
    }
  }
}
