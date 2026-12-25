import { Suspense, use } from "react";
import { Link, useLoaderData } from "react-router";
import { drizzle } from "drizzle-orm/d1";
import { and, count, eq, gt } from "drizzle-orm";
import { ArrowRight, KeyRound, Users } from "lucide-react";
import { session as sessionTable, user } from "@repo/db";
import { cloudflareContext } from "../lib/app-context";
import { sessionContext } from "../lib/middleware";
import { cachedClientLoader } from "../lib/client-cache";
import { Badge } from "../components/ui/badge";
import { Skeleton } from "../components/ui/skeleton";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "../components/ui/card";
import type { Route } from "./+types/dashboard";

export const meta: Route.MetaFunction = () => [
  { title: "Dashboard · oh-my-vibecode" },
];

/**
 * PERFORMANCE PATTERN — streaming SSR (the kit's default for slow data):
 * return the promise WITHOUT awaiting it. React Router streams the page
 * shell immediately; <Suspense> fills this in when the query resolves.
 * Only await data that is needed to render the shell (e.g. the session,
 * which authMiddleware already resolved — read it from context for free).
 *
 * Both queries below are created before either is awaited, so D1 runs them
 * concurrently instead of one after the other.
 *
 * COST PATTERN — D1 bills scanned rows and an open tab polls this loader every
 * minute. Your sessions are an indexed lookup; the user total scans the whole
 * table, so each Worker isolate reuses it for USER_COUNT_TTL_MS.
 */
const USER_COUNT_TTL_MS = 60_000;
/** Same number for everybody, so sharing it across requests leaks nothing.
 * Holds the resolved value: Workers cannot share a pending query. */
let userCount: { value: number; at: number } | null = null;

async function countUsers(db: ReturnType<typeof drizzle>): Promise<number> {
  if (userCount && Date.now() - userCount.at < USER_COUNT_TTL_MS) {
    return userCount.value;
  }
  const [row] = await db.select({ value: count() }).from(user);
  userCount = { value: row?.value ?? 0, at: Date.now() };
  return userCount.value;
}

export async function loader({ context }: Route.LoaderArgs) {
  const session = context.get(sessionContext)!;
  const { env } = context.get(cloudflareContext)!;
  const db = drizzle(env.DB);

  // NOT awaited on purpose — replace with your real (possibly slow) queries.
  const stats = Promise.all([
    countUsers(db),
    db
      .select({ value: count() })
      .from(sessionTable)
      .where(
        and(
          eq(sessionTable.userId, session.user.id),
          gt(sessionTable.expiresAt, new Date()),
        ),
      ),
  ]).then(([users, sessions]) => ({
    users,
    sessions: sessions[0]?.value ?? 0,
  }));

  return { name: session.user.name || session.user.email, stats };
}

export const clientLoader = (args: Route.ClientLoaderArgs) =>
  cachedClientLoader(args);

type Stats = { users: number; sessions: number };

function StatValue({ promise, pick }: { promise: Promise<Stats>; pick: keyof Stats }) {
  const stats = use(promise); // React 19: suspends until the promise resolves
  return (
    // data-stat is the hook tests read the value by, so restyling stays free.
    <span data-stat={pick} className="text-3xl font-semibold tabular-nums">
      {stats[pick]}
    </span>
  );
}

function StatSkeleton() {
  // Same box as the real value so the shell does not shift when it streams in.
  return <Skeleton className="h-9 w-14" />;
}

function StatCard({
  label,
  icon: Icon,
  promise,
  pick,
}: {
  label: string;
  icon: typeof Users;
  promise: Promise<Stats>;
  pick: keyof Stats;
}) {
  return (
    <Card size="compact">
      <CardHeader className="flex-row items-center justify-between gap-2">
        <CardDescription>{label}</CardDescription>
        <Icon className="size-4 text-muted-foreground" aria-hidden />
      </CardHeader>
      <CardContent>
        <Suspense fallback={<StatSkeleton />}>
          <StatValue promise={promise} pick={pick} />
        </Suspense>
      </CardContent>
    </Card>
  );
}

export default function Dashboard() {
  const { name, stats } = useLoaderData<typeof loader>();

  return (
    <div className="mx-auto w-full max-w-5xl space-y-8">
      <header className="space-y-1">
        <div className="flex flex-wrap items-center gap-3">
          <h1 className="text-xl font-semibold tracking-tight sm:text-2xl">Dashboard</h1>
          <Badge variant="secondary">streaming SSR</Badge>
        </div>
        <p className="break-words text-muted-foreground">
          Welcome back, {name}. This shell renders instantly; the numbers below
          stream in when D1 answers.
        </p>
      </header>

      <div className="grid gap-4 sm:grid-cols-2">
        <StatCard label="Registered users" icon={Users} promise={stats} pick="users" />
        <StatCard
          label="Your active sessions"
          icon={KeyRound}
          promise={stats}
          pick="sessions"
        />
      </div>

      <Card>
        <CardHeader>
          <CardTitle>Next step</CardTitle>
          <CardDescription>
            Add your first feature — the recipe in AGENTS.md walks an agent
            through a full CRUD route step by step.
          </CardDescription>
        </CardHeader>
        <CardContent>
          <Link
            to="/settings"
            prefetch="intent"
            className="inline-flex items-center gap-1.5 text-sm font-medium text-primary underline-offset-4 hover:underline"
          >
            Go to settings
            <ArrowRight className="size-4" aria-hidden />
          </Link>
        </CardContent>
      </Card>
    </div>
  );
}
