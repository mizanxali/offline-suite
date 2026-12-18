# Offline Suite app sessions

Read the app's own README, the [cross-app interfaces](README.md#how-the-apps-work-together) and [sync rules](README.md#sync-rules) in README.md, and [DEVELOPMENT.md](DEVELOPMENT.md) before changing an app.

## Working in parallel

- For an individual app, work under `apps/<slug>/`. Other sessions may be editing the same checkout. Preserve their changes and stage only your files if asked to commit.
- Coordinate changes to shared packages, clients, dependencies and lockfiles with the integration session. Keep the adjacent `../offline-protocol-sdk` checkout intact unless explicitly working on the SDK.
- Share one `npm run dev` server per checkout. Use a separate browser profile for each session, such as `http://localhost:5173/?profile=keep-dev`. Use separate profiles for each peer in a sync test.
- One integration session should run production builds, regenerate the phone registry and rebuild native clients (Mac, iPhone and Android) in a shared checkout. App sessions can run their own tests independently.

## App contract

- Default export a React component from `web/index.tsx` for macOS and web and a React Native component from `ios/index.tsx` for iPhone and Android (one client in `clients/mobile`; use `@suite/ui/native` instead of iOS-only APIs). Both take `AppProps` from `@suite/workspace`. The clients discover these entry points automatically at build time.
- Use the injected `workspace` for data, files, events and device communication. The host owns the SDK instance. Handle an unset personal space, namespace documents with `documentId` from `@suite/contracts`, flush writes and unsubscribe on unmount.
- Put portable logic in `shared/` and scenarios in `tests/`. Run `npx tsx --test apps/<slug>/tests/*.test.ts` and `npm run typecheck` from the project root. Type checking covers all apps.
- Record run instructions, dependencies, test results and remaining integration work in the app's README.md. Distinguish in-memory fixture tests from real SDK, simulator and physical device results.
