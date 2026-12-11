// A check that a binary built with the flags of spectron's build honours giving up a permission: run.sh compiles this file with them and runs it.
// It opens a file, gives up writing, and then may not create another file, though it still writes through the one it holds; it gives up reading, and may not read.
// usage: permissions_probe <a folder it may write to> <a file it may read>
import { giveUp } from "../permissions.ts";

const [dir, readable] = Deno.args;
const held = Deno.openSync(`${dir}/held.txt`, { write: true, create: true, truncate: true });
const refused = (f: () => void) => { try { f(); return false; } catch (e) { return e instanceof Deno.errors.NotCapable; } };
const mayWrite = !refused(() => Deno.writeTextFileSync(`${dir}/before.txt`, "x"));
giveUp("write");
const wrote = !refused(() => Deno.writeTextFileSync(`${dir}/after.txt`, "x"));
held.writeSync(new TextEncoder().encode("still writes through the held file\n"));
held.close();
const mayRead = !refused(() => Deno.readTextFileSync(readable));
giveUp("read");
const read = !refused(() => Deno.readTextFileSync(readable));
console.log(`before: write ${mayWrite ? "allowed" : "refused"}; after giving up: write ${wrote ? "allowed" : "refused"}, held file written, read ${read ? "allowed" : "refused"} (it was ${mayRead ? "allowed" : "refused"})`);
Deno.exit(mayWrite && !wrote && mayRead && !read ? 0 : 1);
