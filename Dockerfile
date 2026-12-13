FROM node:22-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
# The local NER model, downloaded at build time only: at run time remote models are off.
# Pinned to one revision (saved in a subfolder named after it, moved to where the service reads it),
# and each file checked against the hashes of the files that were evaluated.
RUN node --input-type=module -e "import { env, pipeline } from '@huggingface/transformers'; \
  env.cacheDir = '/app/models'; \
  await pipeline('token-classification', 'Xenova/bert-base-NER', \
    { dtype: 'q8', revision: '8e892123e8b7c2c0c2bd1dcb598b7d244c4e53aa' });" \
  && cd /app/models/Xenova/bert-base-NER \
  && REV=8e892123e8b7c2c0c2bd1dcb598b7d244c4e53aa \
  && if [ -d "$REV" ]; then cp -R "$REV"/. . && rm -rf "$REV"; fi \
  && printf '%s\n' \
    'a73a2eccc921bbdea95a94b49a157d3694b5c2abbae7a6f3000e14404a9c31a8  config.json' \
    '343989712a36cd8b253efeaf8baf6a08b9d2583f78e395e83832e8ee9f8d8ee1  tokenizer.json' \
    '5be1a180e9badb4811a6c31502d70fb35a085af5457982937419c42d7530bae6  tokenizer_config.json' \
    'caaee70a5518ec7f9e46e5308fcc9263a8c227703a9ce46cf61c69a552349648  onnx/model_quantized.onnx' \
  | sha256sum -c -
COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
RUN npm run build

FROM node:22-slim
ENV NODE_ENV=production
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY --from=build /app/dist ./dist
COPY --from=build /app/models ./models
USER node
EXPOSE 3000
CMD ["node", "dist/index.js"]
