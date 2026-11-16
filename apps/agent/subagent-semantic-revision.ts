export const SUBAGENT_MEMORY_READ_REQUIRED = 'SUBAGENT_MEMORY_READ_REQUIRED';

/** Per-worker read receipts. Checkpoint revisions advance for transcripts and
 * host observations too; only semantic commits invalidate a semantic read.
 * Receipts never survive an actor restart or grant access to another task. The
 * durable memory service still CASes the actual latest checkpoint revision. */
export class SubagentSemanticRevision {
  private epoch = 0;
  private readonly reads = new Map<number, number>();
  private readRequired = false;

  observe(revision: number) {
    this.valid(revision);
    this.remember(revision);
    this.readRequired = false;
  }

  get requiresRead() {
    return this.readRequired;
  }

  assertCurrent(expectedRevision: number, currentCheckpointRevision: number) {
    this.valid(expectedRevision);
    this.valid(currentCheckpointRevision);
    if (
      this.readRequired ||
      (expectedRevision !== currentCheckpointRevision &&
        this.reads.get(expectedRevision) !== this.epoch)
    ) {
      this.readRequired = true;
      throw Object.assign(Error('语义记忆修订已变化或读取凭据已失效，请先read_subagent_memory'), {
        code: SUBAGENT_MEMORY_READ_REQUIRED,
      });
    }
  }

  committed(revision: number, semanticWrite: boolean) {
    this.valid(revision);
    if (semanticWrite) this.epoch++;
    this.remember(revision);
  }

  private remember(revision: number) {
    this.reads.set(revision, this.epoch);
    while (this.reads.size > 128) this.reads.delete(this.reads.keys().next().value!);
  }

  private valid(revision: number) {
    if (!Number.isSafeInteger(revision) || revision < 0)
      throw Error('语义记忆修订必须为非负安全整数');
  }
}
