import { Suspense, use } from "react";
import { Form, data, useFetcher, useFetchers, useNavigation } from "react-router";
import { and, desc, eq, gt } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import { Monitor, ShieldCheck, ShieldAlert } from "lucide-react";
import { session as sessionTable } from "@repo/db";
import { buildAuth } from "../lib/auth.server";
import { authErrorMessage, authErrorStatus } from "../lib/auth-actions.server";
import { cloudflareContext } from "../lib/app-context";
import { sessionContext } from "../lib/middleware";
import { cachedClientLoader } from "../lib/client-cache";
import { deviceLabel } from "../lib/device-label";
import { limitAuthAttempt } from "../lib/rate-limit.server";
import { MAX_NAME_LENGTH, field, type FormErrors } from "../lib/validation";
import { EmptyState } from "../components/empty-state";
import { LocalTime } from "../components/local-time";
import { useToastOnChange } from "../components/toast";
import { Field } from "../components/field";
import { Alert } from "../components/ui/alert";
import { Badge } from "../components/ui/badge";
import { Button } from "../components/ui/button";
import { Skeleton } from "../components/ui/skeleton";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "../components/ui/card";
import type { Route } from "./+types/settings";

export const meta: Route.MetaFunction = () => [
  { title: "Settings · oh-my-vibecode" },
];

/** A device list, not a history: the newest ones are enough to spot a stranger. */
const MAX_SESSIONS = 50;

export async function loader({ context }: Route.LoaderArgs) {
  // The profile comes from the session authMiddleware already resolved — no
  // second session lookup. Start the device query without blocking the profile.
  const session = context.get(sessionContext)!;
  const { env } = context.get(cloudflareContext)!;
  const sessions = drizzle(env.DB)
    // Never the token: it is a live credential, and anything a loader returns is
    // readable by scripts on the page — unlike the httpOnly session cookie.
    .select({
      id: sessionTable.id,
      createdAt: sessionTable.createdAt,
      ipAddress: sessionTable.ipAddress,
      userAgent: sessionTable.userAgent,
    })
    .from(sessionTable)
    .where(and(eq(sessionTable.userId, session.user.id), gt(sessionTable.expiresAt, new Date())))
    .orderBy(desc(sessionTable.createdAt))
    .limit(MAX_SESSIONS)
    .then((rows) => rows);

  return {
    user: session.user,
    currentSessionId: session.session.id,
    sessions,
  };
}

export const clientLoader = (args: Route.ClientLoaderArgs) =>
  cachedClientLoader(args);

/** What every branch of the action returns, so `actionData` has one shape. */
type ActionResult = {
  errors: FormErrors;
  message?: string;
  values?: { name?: string };
};

const ok = (message: string, headers?: HeadersInit) =>
  data<ActionResult>({ errors: {}, message }, headers ? { headers } : undefined);
const fail = (errors: FormErrors, status = 400, values?: { name?: string }) =>
  data<ActionResult>({ errors, values }, { status });

/**
 * One action, several intents — the pattern to copy when a page has more than
 * one form. Each <Form> carries a hidden `intent` field.
 */
export async function action({ request, context }: Route.ActionArgs) {
  const { env } = context.get(cloudflareContext)!;
  const auth = buildAuth(env);
  const form = await request.formData();
  const intent = field(form, "intent");
  const session = context.get(sessionContext)!;

  try {
    switch (intent) {
      case "update-profile": {
        const name = field(form, "name");
        if (!name) return fail({ name: "Name is required." }, 400, { name });
        if (name.length > MAX_NAME_LENGTH) {
          return fail(
            { name: `Keep it under ${MAX_NAME_LENGTH} characters.` },
            400,
            { name },
          );
        }
        const { headers: authHeaders } = await auth.api.updateUser({
          body: { name },
          headers: request.headers,
          returnHeaders: true,
        });
        // authMiddleware resolved the session before this action, and a no-JS
        // POST renders this same request's loaders — without this every
        // screen would show the old name after a successful save.
        context.set(sessionContext, { ...session, user: { ...session.user, name } });
        const outHeaders = new Headers();
        for (const cookie of authHeaders.getSetCookie()) {
          outHeaders.append("Set-Cookie", cookie);
        }
        return ok("Profile updated.", outHeaders);
      }

      case "revoke-session": {
        const id = field(form, "sessionId");
        if (!id) return fail({ form: "Session id is required." });
        if (id === session.session.id) {
          return fail({
            form: "Use Log out in the header to end your current session.",
          });
        }
        // Scoped to this user, so somebody else's session id finds nothing. A
        // miss means the device is already signed out, which is what was asked.
        const [target] = await drizzle(env.DB)
          .select({ token: sessionTable.token })
          .from(sessionTable)
          .where(and(eq(sessionTable.id, id), eq(sessionTable.userId, session.user.id)));
        if (target) {
          await auth.api.revokeSession({
            body: { token: target.token },
            headers: request.headers,
          });
        }
        return ok("That device was signed out.");
      }

      case "resend-verification": {
        if (session.user.emailVerified) {
          return ok("Your email is already verified.");
        }
        const limit = await limitAuthAttempt(
          env,
          request,
          "resend-verification",
          { window: 300, max: 5 },
        );
        if (limit.blocked) return fail({ form: limit.message }, 429);
        const email = session.user.email;
        await auth.api.sendVerificationEmail({
          body: { email, callbackURL: "/verify-email" },
          headers: request.headers,
        });
        return ok("Verification email sent.");
      }

      default:
        return fail({ form: "Unknown action." });
    }
  } catch (error) {
    return fail(
      { form: authErrorMessage(error, "That did not work. Try again.") },
      authErrorStatus(error),
    );
  }
}

export default function Settings({ loaderData, actionData }: Route.ComponentProps) {
  const { user, sessions, currentSessionId } = loaderData;
  const navigation = useNavigation();
  const errors = actionData?.errors ?? {};

  // Successful actions announce themselves through the toast region.
  useToastOnChange(actionData?.message, "success", actionData);

  const savingProfile =
    navigation.formData?.get("intent") === "update-profile";

  return (
    <div className="mx-auto w-full max-w-3xl space-y-8">
      <header className="space-y-1">
        <h1 className="text-xl font-semibold tracking-tight sm:text-2xl">Settings</h1>
        <p className="text-muted-foreground">
          Your profile and the devices currently signed in.
        </p>
      </header>

      {errors.form && <Alert variant="destructive">{errors.form}</Alert>}
      {/* The toast needs JS; without it this is the only sign the save worked. */}
      {actionData?.message && (
        <noscript>
          <Alert>{actionData.message}</Alert>
        </noscript>
      )}

      <Card>
        <CardHeader>
          <CardTitle>Profile</CardTitle>
          <CardDescription>
            Your display name is shown across the app.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-6">
          {/* The email block sits OUTSIDE this form on purpose: its resend
              button is its own fetcher form, and a <form> inside a <form> is
              invalid HTML — the browser drops the inner one, which breaks
              hydration and would submit the wrong action without JS. */}
          <Form method="post" className="space-y-4">
            <input type="hidden" name="intent" value="update-profile" />
            <Field
              label="Name"
              name="name"
              defaultValue={actionData?.values?.name ?? user.name}
              error={errors.name}
              autoComplete="name"
              maxLength={MAX_NAME_LENGTH}
              required
            />
            <div className="flex justify-end">
              <Button type="submit" disabled={savingProfile}>
                {savingProfile ? "Saving…" : "Save changes"}
              </Button>
            </div>
          </Form>

          <div className="grid gap-2 border-t pt-6">
            <p className="text-sm font-medium">Email</p>
            <div className="flex flex-wrap items-center gap-2">
              <span className="min-w-0 break-all text-sm text-muted-foreground">
                {user.email}
              </span>
              {user.emailVerified ? (
                <Badge variant="secondary">
                  <ShieldCheck className="size-3" aria-hidden />
                  Verified
                </Badge>
              ) : (
                <Badge variant="outline">
                  <ShieldAlert className="size-3" aria-hidden />
                  Unverified
                </Badge>
              )}
            </div>
            {!user.emailVerified && (
              <div className="pt-1">
                <ResendVerification />
              </div>
            )}
          </div>
        </CardContent>
      </Card>

      <Suspense fallback={<Skeleton className="h-48 w-full" />}>
        <SessionsCard sessions={sessions} currentSessionId={currentSessionId} />
      </Suspense>
    </div>
  );
}

function SessionsCard({ sessions: pending, currentSessionId }: {
  sessions: Route.ComponentProps["loaderData"]["sessions"];
  currentSessionId: string;
}) {
  const sessions = use(pending);
  // Optimistic: a row disappears the moment its revoke is submitted. It stays
  // mounted (hidden) so its fetcher can still toast or show an error.
  const revoking = useFetchers()
    .filter((f) => f.formData?.get("intent") === "revoke-session")
    .map((f) => f.formData?.get("sessionId"));
  return (
    <Card>
      <CardHeader>
        <CardTitle>Active sessions</CardTitle>
        <CardDescription>
          {sessions.length} {sessions.length === 1 ? "device" : "devices"} signed in.
        </CardDescription>
      </CardHeader>
      <CardContent>
        {sessions.length === 0 ? (
          <EmptyState
            icon={Monitor}
            title="No active sessions"
            description="Sessions appear here as you sign in from other devices."
          />
        ) : (
          <ul className="divide-y rounded-lg border">
            {sessions.map((item) => {
              const isCurrent = item.id === currentSessionId;
              return (
                <li
                  key={item.id}
                  hidden={revoking.includes(item.id)}
                  className="flex flex-col gap-3 p-4 sm:flex-row sm:items-start"
                >
                  <Monitor
                    className="mt-0.5 hidden size-4 shrink-0 text-muted-foreground sm:block"
                    aria-hidden
                  />
                  <div className="min-w-0 flex-1 space-y-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <p
                        className="min-w-0 flex-1 truncate text-sm font-medium"
                        title={item.userAgent || undefined}
                      >
                        {deviceLabel(item.userAgent)}
                      </p>
                      {isCurrent && <Badge variant="secondary">This device</Badge>}
                    </div>
                    <p className="text-xs text-muted-foreground">
                      {item.ipAddress || "no IP"} · signed in{" "}
                      <LocalTime value={item.createdAt} />
                    </p>
                  </div>
                  {!isCurrent && (
                    <div className="flex shrink-0 justify-end">
                      <RevokeSessionButton sessionId={item.id} />
                    </div>
                  )}
                </li>
              );
            })}
          </ul>
        )}
      </CardContent>
    </Card>
  );
}

/** Revoking is a fetcher submit so the page (and the rest of the list) never
 * re-navigates — only this row's button shows progress. */
function RevokeSessionButton({ sessionId }: { sessionId: string }) {
  const fetcher = useFetcher<typeof action>();
  const busy = fetcher.state !== "idle";
  useToastOnChange(fetcher.data?.message, "success", fetcher.data);

  return (
    <fetcher.Form method="post" className="space-y-2">
      {fetcher.data?.errors.form && <Alert variant="destructive">{fetcher.data.errors.form}</Alert>}
      <input type="hidden" name="intent" value="revoke-session" />
      <input type="hidden" name="sessionId" value={sessionId} />
      <Button type="submit" variant="ghost" size="sm" disabled={busy}>
        {busy ? "Signing out…" : "Sign out"}
      </Button>
    </fetcher.Form>
  );
}

function ResendVerification() {
  const fetcher = useFetcher<typeof action>();
  const busy = fetcher.state !== "idle";
  useToastOnChange(fetcher.data?.message, "success", fetcher.data);

  return (
    <fetcher.Form method="post" className="space-y-2">
      {fetcher.data?.errors.form && <Alert variant="destructive">{fetcher.data.errors.form}</Alert>}
      <input type="hidden" name="intent" value="resend-verification" />
      <Button type="submit" variant="outline" size="sm" disabled={busy}>
        {busy ? "Sending…" : "Resend verification email"}
      </Button>
    </fetcher.Form>
  );
}
