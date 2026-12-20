import { IconGitBranch, IconTrash } from "@tabler/icons-react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { Fragment, useState } from "react";
import {
  PageEmpty,
  PageRows,
  PageSection,
} from "@/components/layout/page-shell";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  Item,
  ItemActions,
  ItemContent,
  ItemDescription,
  ItemMedia,
  ItemTitle,
} from "@/components/ui/item";
import { Separator } from "@/components/ui/separator";
import { ErrorState, LoadingState } from "@/components/ui/states";
import {
  createWorktreeMutationOptions,
  removeWorktreeMutationOptions,
} from "@/lib/parity/mutations";
import { worktreesQueryOptions } from "@/lib/parity/queries";
import { relativeTime } from "@/lib/relative-time";
import { queryClient } from "@/query-client";

const HOSTS = ["local", "remote", "cloud"] as const;

/** G3 — background/cloud coding runs in fresh git worktrees, resumable by session id. */
export function WorktreesPanel() {
  const worktrees = useQuery(worktreesQueryOptions());
  const [repository, setRepository] = useState("");
  const [host, setHost] = useState<(typeof HOSTS)[number]>("local");
  const create = useMutation(createWorktreeMutationOptions(queryClient));
  const remove = useMutation(removeWorktreeMutationOptions(queryClient));

  return (
    <PageSection
      description="Each coding run gets its own branch and worktree. Resume it later by its session id."
      title="Worktrees"
    >
      <div className="mt-4 flex flex-col gap-2 sm:flex-row">
        <Input
          aria-label="Repository path"
          onChange={(event) => setRepository(event.target.value)}
          placeholder="Repository path on the host"
          value={repository}
        />
        <div className="flex gap-2">
          <select
            aria-label="Agent host"
            className="h-9 rounded-lg border border-input bg-transparent px-2 text-sm"
            onChange={(event) =>
              setHost(event.target.value as (typeof HOSTS)[number])
            }
            value={host}
          >
            {HOSTS.map((option) => (
              <option key={option} value={option}>
                {option}
              </option>
            ))}
          </select>
          <Button
            disabled={create.isPending || !repository.trim()}
            onClick={() =>
              create.mutate({ repository: repository.trim(), host })
            }
            size="sm"
          >
            <IconGitBranch />
            New worktree
          </Button>
        </div>
      </div>
      {create.error ? <ErrorState>{create.error.message}</ErrorState> : null}
      {worktrees.isPending ? <LoadingState /> : null}
      {worktrees.data && worktrees.data.length === 0 ? (
        <PageEmpty>No worktrees yet.</PageEmpty>
      ) : null}
      {worktrees.data && worktrees.data.length > 0 ? (
        <PageRows>
          {worktrees.data.map((worktree, index) => (
            <Fragment key={worktree.id}>
              {index > 0 ? <Separator /> : null}
              <Item size="sm">
                <ItemMedia>
                  <IconGitBranch aria-hidden="true" className="size-4" />
                </ItemMedia>
                <ItemContent>
                  <ItemTitle>
                    {worktree.branch} · {worktree.host}
                  </ItemTitle>
                  <ItemDescription>
                    {worktree.worktreePath} · {worktree.status} · session{" "}
                    {worktree.sessionId} · {relativeTime(worktree.createdAt)}
                  </ItemDescription>
                </ItemContent>
                <ItemActions>
                  <Button
                    aria-label="Remove worktree"
                    onClick={() => remove.mutate(worktree.id)}
                    size="icon-sm"
                    variant="ghost"
                  >
                    <IconTrash />
                  </Button>
                </ItemActions>
              </Item>
            </Fragment>
          ))}
        </PageRows>
      ) : null}
      {remove.error ? <ErrorState>{remove.error.message}</ErrorState> : null}
    </PageSection>
  );
}
