FROM node:24-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --no-fund --no-audit
COPY tsconfig.json ./
COPY src ./src
COPY test ./test
RUN npx tsc -p tsconfig.json

FROM node:24-slim
ENV NODE_ENV=production
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-fund --no-audit
COPY --from=build /app/dist ./dist
COPY src/store/migrations ./src/store/migrations
COPY config ./config
# Written by `ant apply`: maps agents/ and environments/ to their Managed Agents ids.
# (Alternatively drop this line and set FABRIEK_AGENT_REVIEWER / FABRIEK_ENVIRONMENT_ID.)
COPY claude-lock.json ./
USER node
EXPOSE 8080
CMD ["node", "dist/src/main.js"]
