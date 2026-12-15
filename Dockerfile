FROM public.ecr.aws/docker/library/node:24-alpine AS builder
WORKDIR /app
COPY package*.json ./
RUN npm ci
COPY . .
RUN npm run build

FROM public.ecr.aws/docker/library/node:24-alpine
ENV NODE_ENV=production
RUN addgroup -g 1001 -S app && adduser -S app -u 1001
WORKDIR /app
COPY package*.json ./
# Runtime dependencies only: no test, lint or build tools in the image.
RUN npm ci --omit=dev --ignore-scripts && npm cache clean --force
COPY --from=builder /app/dist ./dist
RUN mkdir -p /data && chown app:app /data
USER app
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=3s CMD wget -qO- http://localhost:3000/health || exit 1
CMD ["node", "dist/index.js"]
