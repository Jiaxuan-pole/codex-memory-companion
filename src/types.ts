export type Scope = "project" | "global";
export type Kind = "fact" | "rule";

export interface Draft {
  readonly text: string;
  readonly scope: Scope;
  readonly kind: Kind;
  readonly key?: string;
  readonly correctPerson?: true;
}

export interface Note extends Draft {
  readonly id: string;
  readonly created: string;
  readonly source: "user" | "manual" | "native" | "agent";
}
