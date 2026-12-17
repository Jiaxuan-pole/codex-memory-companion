import { CodexThread, SupersededWake } from "./codex.js";
import { Resident } from "./resident.js";
import { ProjectWorker } from "./project-worker.js";
import type { Nudge } from "./kibitzer.js";
import { resolveModel } from "./model.js";
import { boundProject } from "./sessions.js";
import { Store } from "./store.js";
import { scopedDraft } from "./scope.js";
import { semanticDraft } from "./semantic.js";
import type { Classification } from "./scope.js";
import type { Note } from "./types.js";

export interface Job {
  session: string;
  project: string;
  cwd?: string;
  model?: string;
  turn?: string;
  epoch?: number;
  revision?: number;
  transcript?: string;
  tool?: string;
  before?: boolean;
  event: "prompt" | "tool" | "project";
  query: string;
  capture: boolean;
  notes: readonly Note[];
}

export interface Decision {
  accepted?: boolean;
  id?: string;
  nudges?: Nudge[];
  classification?: Classification;
  quote?: string;
}

interface Lane {
  facts?: CodexThread;
  advisor?: Resident;
  model?: string;
  generation: number;
  cooldown: Record<"facts" | "advisor", { until: number; failures: number }>;
  revision: number;
  epoch: number;
  observed: Map<string, string>;
  outputAt: number[];
  interrupt?: () => void;
  advising?: boolean;
}

interface Pending {
  job: Job;
  onFirst: ((nudge: Nudge) => void) | undefined;
  finish: (decision: Decision) => void;
  reject: (reason: Error) => void;
}

async function retire(lane: Lane) {
  const active = [lane.facts, lane.advisor];
  delete lane.facts;
  delete lane.advisor;
  lane.observed.clear();
  await Promise.all(active.map(t => t?.close()));
}

export class Secretary {
  readonly #lanes = new Map<string, Lane>();
  readonly #waiting = new Map<Lane, Pending>();
  readonly #running = new Set<Lane>();
  #projects?: ProjectWorker;
  #closed = false;
  constructor(readonly home: string, readonly env: NodeJS.ProcessEnv) {}

  // A read-only question can use the first accepted observation before the model signs off.
  async dispatch(job: Job): Promise<Decision> {
    if (job.event === "project") {
      if (this.#closed || this.env.COMPANION_PROJECT_FACTS === "off" ||
          this.env.COMPANION_ADVISOR === "offline" || this.env.COMPANION_MODEL_URL ||
          !job.model || job.model !== resolveModel(this.env).model) return {};
      this.#projects ??= new ProjectWorker(this.home, this.env, job.model, () => this.#schedule());
      this.#projects.wake({ project: job.project, session: job.session, turn: job.turn ?? "",
        cursor: -1, lastMessage: job.query });
      this.#schedule();
      return { accepted: true };
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    let onFirst: Pending["onFirst"];
    const release = new Promise<Nudge | undefined>(resolve => {
      if (job.event === "prompt" && !job.capture) onFirst = resolve;
      timer = setTimeout(() => resolve(undefined), job.before ? 100 : 9900);
    });
    try {
      const result = this.submit(job, onFirst);
      const ready = await Promise.race([result, release]);
      if (ready && !("path" in ready)) return ready;
      void result.then(answer => {
        const remaining = answer.nudges?.filter(nudge => nudge.path !== ready?.path);
        if (!remaining?.length || this.#closed || boundProject(this.home, job.session) !== job.project) return;
        const store = new Store(this.home, job.project);
        try {
          if (job.turn === undefined || job.epoch === undefined || job.revision === undefined) return;
          store.enqueue(job.session, remaining, { turn: job.turn, epoch: job.epoch, revision: job.revision });
        } finally {
          store.close();
        }
      }).catch(() => console.error("Memory Companion: deferred advisor unavailable."));
      return ready ? { nudges: [ready] } : {};
    } finally {
      clearTimeout(timer);
    }
  }

  async submit(job: Job, onFirst?: Pending["onFirst"]): Promise<Decision> {
    if (this.#closed || boundProject(this.home, job.session) !== job.project) return {};
    // A delayed bridge request must not displace the current turn, even briefly.
    if (job.turn !== undefined) {
      const store = new Store(this.home, job.project);
      try {
        if (store.currentTurn(job.session) !== job.turn ||
            (job.epoch !== undefined && store.epoch(job.session) !== job.epoch) ||
            (!job.capture && job.revision !== undefined && store.revision() !== job.revision)) return {};
      } finally {
        store.close();
      }
    }
    const key = job.project + ":" + job.session;
    const lane: Lane = this.#lanes.get(key) ?? {
      generation: 0, revision: 0, epoch: 0, observed: new Map(), outputAt: [],
      cooldown: { facts: { until: 0, failures: 0 }, advisor: { until: 0, failures: 0 } },
    };
    this.#lanes.set(key, lane);
    const queued = this.#waiting.get(lane);
    if (job.event === "tool" && queued?.job.event === "prompt") return {};
    if (job.event === "prompt" && this.#running.has(lane)) {
      lane.generation++;
      lane.interrupt?.();
    }
    return new Promise((finish, reject) => {
      queued?.finish({});
      this.#waiting.set(lane, { job, onFirst, finish, reject });
      this.#schedule();
    });
  }

  #schedule(): void {
    if (this.#closed) return;
    const ready = [...this.#waiting].filter(([lane]) => !this.#running.has(lane));
    const next = ready.find(([, pending]) => pending.job.capture) ?? ready[0];
    if (!next) {
      if (!this.#running.size) this.#projects?.start();
      return;
    }
    const [lane, pending] = next;
    if (this.#running.size + Number(!!this.#projects?.busy) >= 2) {
      // Saves need the live hook. Yield one advisor slot, never a running classification.
      if (!pending.job.capture) return;
      if (this.#projects?.busy) return this.#projects.yield();
      [...this.#running].find(active => active.advising)?.interrupt?.();
      return;
    }
    this.#waiting.delete(lane);
    this.#running.add(lane);
    void this.#decide(lane, pending, lane.generation).then(pending.finish, pending.reject).finally(() => {
      this.#running.delete(lane);
      this.#schedule();
    });
  }

  async #decide(lane: Lane, { job, onFirst }: Pending, generation: number): Promise<Decision> {
    const { model } = resolveModel(this.env);
    if (!model || (job.model !== undefined && job.model !== model) ||
        this.env.COMPANION_ADVISOR === "offline" || this.env.COMPANION_MODEL_URL) return {};
    const capture = job.capture && job.event === "prompt";
    if (lane.cooldown[capture ? "facts" : "advisor"].until > Date.now()) throw new Error("Secretary cooling down");
    const store = new Store(this.home, job.project);
    const revision = job.revision ?? store.revision();
    const epoch = job.epoch ?? store.epoch(job.session);
    const live = () => !this.#closed && lane.generation === generation &&
      (job.turn === undefined || store.currentTurn(job.session) === job.turn) &&
      epoch === store.epoch(job.session) && boundProject(this.home, job.session) === job.project;
    const current = () => live() && revision === store.revision();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      if (lane.model !== model || lane.revision !== revision || lane.epoch !== epoch) await retire(lane);
      if (!(capture ? live() : current())) return {};
      lane.revision = revision;
      lane.epoch = epoch;
      lane.model = model;
      const available = store.list().filter(n => !store.seen(job.session, n.id));
      const byId = new Map(available.map(note => [note.id, note]));
      const offered = job.notes.slice(0, 8).flatMap(n => byId.get(n.id) ?? []);
      const answer: Decision = {};
      if (capture) {
        if (lane.facts && lane.facts.turns >= 16) {
          await lane.facts.close();
          delete lane.facts;
          lane.observed.clear();
          if (!live()) return {};
        }
        const events = store.activities(job.session);
        const delta = events.filter(event => lane.observed.get(event.id) !== event.summary);
        const facts = lane.facts ??= new CodexThread(model, this.env);
        Object.assign(answer, await Promise.race([
          facts.classify(job, delta),
          new Promise<never>((_, reject) => {
            lane.interrupt = () => reject(new SupersededWake());
            timer = setTimeout(() => reject(new Error("Fact extraction timeout")), 9300);
          }),
        ]));
        clearTimeout(timer);
        if (!live()) return {};
        if (!current()) return answer;
        lane.cooldown.facts.failures = 0;
        lane.observed = new Map(events.map(e => [e.id, e.summary]));
      }
      const saving = job.capture && answer.classification &&
        (scopedDraft(job.query, answer.classification) ?? semanticDraft(job.query, answer.classification, answer.quote));
      if (offered.length && !saving && lane.cooldown.advisor.until <= Date.now()) {
        if ([...this.#waiting].some(([other, pending]) => pending.job.capture && !this.#running.has(other))) return answer;
        lane.advising = true;
        const advisor = lane.advisor ??= new Resident(this.home, model, this.env, lane.outputAt);
        const nudges = await Promise.race([
          advisor.wake(job, available, offered, current, onFirst),
          new Promise<never>((_, reject) => {
            lane.interrupt = () => reject(new SupersededWake());
            timer = setTimeout(() => reject(new Error("Advisor deadline")), 90_000);
          }),
        ]);
        lane.cooldown.advisor.failures = 0;
        if (!current()) {
          await retire(lane);
          return {};
        }
        if (nudges.length) answer.nudges = nudges;
      }
      return answer;
    } catch (error) {
      await retire(lane);
      if (error instanceof SupersededWake || this.#closed || lane.generation !== generation) return {};
      const cooldown = lane.advising ? lane.cooldown.advisor : lane.cooldown.facts;
      cooldown.until = Date.now() + Math.min(60000, 3000 * 2 ** cooldown.failures++);
      if (error instanceof SyntaxError) return {};
      throw error;
    } finally {
      delete lane.interrupt;
      delete lane.advising;
      clearTimeout(timer);
      store.close();
    }
  }

  async close(): Promise<void> {
    this.#closed = true;
    for (const pending of this.#waiting.values()) pending.finish({});
    this.#waiting.clear();
    await Promise.all([...this.#lanes.values()].map(async lane => {
      lane.generation++;
      await retire(lane);
    }));
    this.#lanes.clear();
    await this.#projects?.close();
  }
}
