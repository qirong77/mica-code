export type TurnImage = {
  type: 'image';
  source: { type: 'base64'; media_type: 'image/jpeg' | 'image/png' | 'image/gif' | 'image/webp'; data: string };
};

/** One run, one optional policy. Its instructions and rejected drafts stay out of history. */
export type TurnPolicy = {
  checkpointOnStart?: boolean;
  prepare(signal: AbortSignal): Promise<{ instruction?: string; checkpoint?: boolean } | { reply: string }>;
  /**
   * Checked after accounting for a response, before executing any of its tools.
   * Returning a string ends the turn locally with that reply; an empty string
   * ends it silently (for policies that already emitted their own notice).
   */
  limit?(): string | undefined;
  tools?(
    results: ReadonlyArray<{
      name: string;
      input: string;
      result: string;
      isError: boolean;
      images?: readonly TurnImage[];
    }>,
  ): void;
  steer?(text: string): void;
  review?(
    draft: string,
    signal: AbortSignal,
    truncated: boolean,
  ): Promise<{ action: 'accept' } | { action: 'continue' } | { action: 'replace'; reply: string }>;
};
