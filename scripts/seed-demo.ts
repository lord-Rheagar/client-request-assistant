/** npm run seed-demo: create the synthetic Kestrel Lend engagement in your throwaway workspaces. Safe to run twice. */
import { main } from "../src/seed/run.ts";

await main("seed");
