import { readFileSync } from 'node:fs';
import { once } from 'node:events';
import { serve } from './reader.mjs';

const index = JSON.parse(readFileSync(new URL('./index.json', import.meta.url), 'utf8'));

export const handler = awslambda.streamifyResponse(async (event, stream) => {
  let result;
  try {
    result = await serve(event, index);
  } catch (error) {
    console.error('Game file unavailable', error.name, error.message.slice(0, 100));
    result = { statusCode: 502, headers: { 'cache-control': 'no-store' }, data: Buffer.alloc(0) };
  }
  const { statusCode, headers, data } = result;
  const out = awslambda.HttpResponseStream.from(stream, { statusCode, headers });
  // Lambda emits the HTTP metadata only on the first write, including for HEAD and errors.
  if (!data.length) out.write(Buffer.alloc(0));
  for (let offset = 0; offset < data.length; offset += 65536) {
    if (!out.write(data.subarray(offset, offset + 65536))) await once(out, 'drain');
  }
  out.end();
});
