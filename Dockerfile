FROM --platform=$BUILDPLATFORM node:24.22.3-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json ./
COPY src ./src
COPY oas ./oas
RUN npm run build && npm prune --omit=dev

FROM node:24.22.3-alpine
ENV NODE_ENV=production
WORKDIR /app
COPY --from=build /app/dist ./dist
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/package.json ./package.json
COPY --from=build /app/oas ./oas
USER node
EXPOSE 3000
CMD ["node", "dist/index.js"]
