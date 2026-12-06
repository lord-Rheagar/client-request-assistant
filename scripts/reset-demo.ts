/** npm run reset-demo: restore the start state, removing what test runs added. Throwaway workspaces only. */
import { main } from "../src/seed/run.ts";

await main("reset");
