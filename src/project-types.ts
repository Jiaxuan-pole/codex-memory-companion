export interface ProjectEntry {
  id: string;
  kind: "user" | "assistant" | "tool_call" | "tool_result";
  text: string;
  tool?: string;
  success?: boolean;
  final?: boolean;
}

export interface ProjectFact {
  text: string;
  stage: "decided" | "changed" | "verified" | "deployed" | "resolved";
  evidence: string[];
  key?: string;
}

export interface ProjectJob {
  project: string;
  session: string;
  turn: string;
  transcript?: string;
  cursor: number;
  until?: number;
  lastMessage?: string;
  prompt?: string;
  promptHashes?: readonly string[];
}
