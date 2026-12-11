import { ModelError } from './model.ts';
import { createClient, withRetry, type ClientOptions } from './retry.ts';

/** Undefined if the reply was cut off: on a page without text the model invents some, endlessly. */
export type Ocr = (png: Buffer) => Promise<string | undefined>;

interface Options extends ClientOptions {
  model: string;
}

/** Rejects with a ModelError. Blank output is ''. */
export function createOcr({ model, ...options }: Options): Ocr {
  const client = createClient(options);

  return (png) =>
    withRetry(async (signal) => {
      const completion = await client.chat.completions.create(
        {
          model,
          messages: [
            {
              role: 'user',
              content: [
                { type: 'image_url', image_url: { url: `data:image/png;base64,${png.toString('base64')}` } },
                { type: 'text', text: 'OCR:' },
              ],
            },
          ],
          temperature: 0,
          max_tokens: 4096,
        },
        { signal },
      );
      const choice = completion?.choices?.[0];
      if (!choice) throw new ModelError('invalid_reply');
      if (choice.finish_reason === 'length') return undefined;
      const content: unknown = choice.message?.content;
      if (content == null) return '';
      if (typeof content !== 'string') throw new ModelError('invalid_reply');
      return content;
    });
}
