FROM node:24-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts
COPY tsconfig.json index.html ./
COPY public/ public/
COPY src/ src/
ENV VITE_KONGROO_LIVE=1
RUN npm run build
COPY server/ server/
RUN npm prune --omit=dev --ignore-scripts

FROM node:24-bookworm-slim
WORKDIR /app
ARG KONGROO_RELEASE_PROBE
ENV NODE_ENV=production PORT=8787 KONGROO_RELEASE_PROBE=$KONGROO_RELEASE_PROBE
COPY --from=build /app/package.json package.json
COPY --from=build /app/node_modules node_modules
COPY --from=build /app/dist dist
COPY --from=build /app/server server/
USER node
EXPOSE 8787
CMD ["node", "server/index.mjs"]
