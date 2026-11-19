/**
 * Serves the built-in NATS login: the text of the `.creds` file named by the server's
 * `LOGIN_CREDS_FILE`, read on each request. The login page uses it when the user picks
 * no file of their own. Answers 404 when the variable is unset, so the route is off by
 * default.
 *
 * Anyone who can load the site can read these credentials, so set the variable only
 * where the site sits behind its own login (or on a private network).
 */
import { readFile } from "node:fs/promises";
import { error } from "@sveltejs/kit";
import { env } from "$env/dynamic/private";
import type { RequestHandler } from "./$types";

export const GET: RequestHandler = async () => {
    const path = env.LOGIN_CREDS_FILE;
    if (!path) error(404, "No built-in login");
    let creds: string;
    try {
        creds = await readFile(path, "utf8");
    } catch (cause) {
        console.error(`Cannot read LOGIN_CREDS_FILE ${path}:`, cause);
        error(500, "Built-in login unavailable");
    }
    return new Response(creds, { headers: { "content-type": "text/plain", "cache-control": "no-store" } });
};
