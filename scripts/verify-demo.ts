/** npm run verify-demo: compare the workspaces with the fixture. Exits 1 when they differ. Changes nothing but empty containers. */
import { main } from "../src/seed/run.ts";

await main("verify");
