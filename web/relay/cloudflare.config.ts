import { triggers } from "cf/config";

// The relay credentials Worker, deployed on its own: `npm run deploy` in this folder.
// Its secrets are set once with `cf workers secrets update` (see the README, "Relay").
export default {
  worker: {
    name: "filesync-relay",
    entrypoint: "./index.js",
    compatibilityDate: "2026-12-24",
    // Every minute the spend guard reads the real TURN usage (see budget.js).
    triggers: [triggers.scheduled({ schedule: "* * * * *" })],
  },
};
