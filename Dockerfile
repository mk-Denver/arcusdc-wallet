FROM oven/bun:1.3.14

WORKDIR /app

COPY package.json bun.lock ./
RUN bun install --frozen-lockfile --production

COPY server ./server
COPY public ./public
COPY sdk ./sdk

ENV NODE_ENV=production
EXPOSE 8787

CMD ["bun", "run", "server/index.ts"]
