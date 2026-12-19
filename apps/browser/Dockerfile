# The read-only public-page worker for research (`apps/browser`).
#
# It fetches through the hardened transport (DNS-pinned, SSRF guard, budgets) and runs no browser
# binary, so the image is the pinned Bun release and the source only. Build context is the
# repository root: `src/index.ts` imports `agent-orbo-computer/src/egress` for the optional policy.
FROM oven/bun:1.3.14 AS runtime

RUN groupadd --system --gid 1001 orbo \
  && useradd --system --uid 1001 --gid orbo orbo

WORKDIR /app

# The browser package is a root workspace; its manifest carries no dependencies of its own.
COPY apps/browser/package.json apps/browser/package.json
COPY apps/browser/src apps/browser/src
COPY agent-orbo-computer/src/egress.ts agent-orbo-computer/src/egress.ts

USER orbo:orbo

ENV NODE_ENV=production
ENV BROWSER_HOST=0.0.0.0
ENV BROWSER_PORT=4311
EXPOSE 4311

# The worker refuses to start without a BROWSER_SECRET of at least 24 characters.
CMD ["bun", "apps/browser/src/index.ts"]
