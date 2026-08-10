# No build step and no dependencies: the whole service is one file using Node's own http and fetch.
FROM node:24-alpine

WORKDIR /app
COPY server.mjs ./

ENV PORT=3000
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s CMD wget -qO- http://127.0.0.1:3000/health >/dev/null 2>&1 || exit 1

USER node
CMD ["node", "server.mjs"]
