# Project Foundry

Project Foundry is a silo-ready multi-tenant B2B ordering platform for regional
industrial, MRO, and building-materials distributors.

The public landing page remains at https://tzpca.github.io/foundry/. The
application itself runs locally and in CI; it is not hosted on GitHub Pages.

## Setup

Requires Node.js 22.

```bash
npm ci
npm run build
```

Copy `.env.example` to `.env` if you want local overrides. Variable names only
are listed there. Set `FOUNDRY_DEMO_PASSWORD` before seeding; the value is never
committed.

## Commands

```bash
npm run migrate
npm run seed
npm start
npm run dev
npm run tenant:create -- --slug <slug> --name "<name>" --currency <ISO>
npm run user:create -- --tenant <slug> --email <email> --role distributor_admin
npm test
npm run test:e2e
```

`tenant:create` and `user:create` read the initial password from
`FOUNDRY_NEW_USER_PASSWORD`. `seed` reads demo passwords from
`FOUNDRY_DEMO_PASSWORD` and fails if that variable is unset.

After seeding, open `http://127.0.0.1:3000/t/northline/login` or
`http://127.0.0.1:3000/t/harbor/login`. Demo accounts use `@example.com`
addresses such as `admin@northline.example.com` and
`buyer1@northline.example.com`. Sign in with the password from
`FOUNDRY_DEMO_PASSWORD`.

See [AGENTS.md](AGENTS.md) for contribution rules and [DESIGN.md](DESIGN.md)
for design guardrails.
