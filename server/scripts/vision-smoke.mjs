// Real-model check for photo reading. Usage (from server/):
//   npm run vision:smoke -- ../docs/demo/parking-sign.png
import fs from 'node:fs';
import path from 'node:path';
import { config } from '../src/config/index.js';
import { createOpenAIVision } from '../src/adapters/vision/openai.js';
import { Reading, interpretSign } from '../src/services/signs.js';

const file = process.argv[2];
if (!file) { console.error('Give an image path, e.g. ../docs/demo/parking-sign.png'); process.exit(1); }
const model = config.OPENAI_VISION_MODEL || config.OPENAI_MODEL;
if (!config.OPENAI_API_KEY || !model) { console.error('Set OPENAI_API_KEY and OPENAI_MODEL (or OPENAI_VISION_MODEL) in server/.env'); process.exit(1); }
const ext = path.extname(file).slice(1).replace('jpg', 'jpeg');
const dataUrl = `data:image/${ext};base64,${fs.readFileSync(file).toString('base64')}`;
const t0 = Date.now();
try {
  const out = await createOpenAIVision({ apiKey: config.OPENAI_API_KEY, model }).readSign({ imageDataUrl: dataUrl, hint: 'auto' });
  const reading = Reading.parse(out.reading);
  console.log(`Model: ${out.model} | ${Date.now() - t0} ms | tokens in/out ${out.usage.input}/${out.usage.output}\n`);
  console.log('Reading:', JSON.stringify(reading, null, 2));
  const at = new Date().toISOString();
  console.log('\nInterpretation now:', interpretSign(reading, at, -new Date().getTimezoneOffset()));
} catch (e) {
  console.error('❌', e.message);
  console.error('If the error mentions images or image_url, your model does not accept images: set OPENAI_VISION_MODEL to an image-capable model.');
  process.exit(1);
}
