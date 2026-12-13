import { z } from 'zod';
import type { MaskedText } from '../privacy/pseudonymizer.ts';
import { ModelError } from './model.ts';
import { createClient, withRetry, type ClientOptions } from './retry.ts';

/** One unit-length vector per text, in the same order. Rejects with a ModelError. */
export type Embed = (texts: readonly MaskedText[]) => Promise<Float32Array[]>;

/** Embeds nothing, so search stays BM25 only: for tests. An empty vector matches nothing. */
export const noEmbeddings: Embed = async (texts) => texts.map(() => new Float32Array(0));

const BATCH_SIZE = 64;

const reply = z.object({
  data: z.array(z.object({ index: z.number().int(), embedding: z.array(z.number()).min(1) })),
});

interface Options extends ClientOptions {
  model: string;
}

export function createEmbedder({ model, ...options }: Options): Embed {
  const client = createClient(options);

  return async (texts) => {
    const vectors: Float32Array[] = [];
    for (let first = 0; first < texts.length; first += BATCH_SIZE) {
      const input = texts.slice(first, first + BATCH_SIZE);
      const batch = await withRetry(async (signal) => {
        // 'float': the SDK otherwise asks for base64, which not every server supports.
        const parsed = reply.safeParse(await client.embeddings.create({ model, input, encoding_format: 'float' }, { signal }));
        const data = parsed.success ? parsed.data.data.toSorted((a, b) => a.index - b.index) : [];
        if (data.length !== input.length || data.some((item, i) => item.index !== i)) throw new ModelError('invalid_reply');
        return data.map(({ embedding }) => unitLength(embedding));
      });
      vectors.push(...batch);
    }
    return vectors;
  };
}

/** So that the dot product of two vectors is their cosine. */
function unitLength(vector: readonly number[]): Float32Array {
  const length = Math.hypot(...vector);
  if (!(length > 0)) throw new ModelError('invalid_reply');
  return Float32Array.from(vector, (value) => value / length);
}
