import {
  IconDots,
  IconGridDots,
  IconList,
  IconPencil,
  IconPlus,
  IconTrash,
} from "@tabler/icons-react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { Link, useNavigate } from "@tanstack/react-router";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  Item,
  ItemActions,
  ItemContent,
  ItemDescription,
  ItemTitle,
} from "@/components/ui/item";
import { Separator } from "@/components/ui/separator";
import { ErrorState, LoadingState } from "@/components/ui/states";
import {
  createPageMutationOptions,
  deletePageMutationOptions,
  movePageMutationOptions,
} from "@/lib/pages/mutations";
import {
  type PageRecord,
  pagesQueryOptions,
  pageTree,
  spaceQueryOptions,
} from "@/lib/pages/queries";
import { queryClient } from "@/query-client";
import { SpaceKnowledgeSearch } from "./space-context";
import { SpaceFiles } from "./space-files";

type View = "list" | "grid";

/**
 * Space home (G20): the space's nested pages as a list outline or a card grid, with
 * page tools — create (top-level or under a parent), rename inline, move under a
 * different parent, and delete (children are reparented by the server). Plus the
 * space's PDFs and the space's knowledge search (G21).
 */
export function SpaceDetail({ spaceId }: { spaceId: string }) {
  const space = useQuery(spaceQueryOptions(spaceId));
  const pages = useQuery(pagesQueryOptions(spaceId));
  const create = useMutation(createPageMutationOptions(queryClient));
  const remove = useMutation(deletePageMutationOptions(queryClient));
  const move = useMutation(movePageMutationOptions(queryClient));
  const navigate = useNavigate();
  const [title, setTitle] = useState("");
  const [parentId, setParentId] = useState<string | null>(null);
  const [view, setView] = useState<View>("list");
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameValue, setRenameValue] = useState("");
  const [movingId, setMovingId] = useState<string | null>(null);

  async function onCreate(event: React.FormEvent) {
    event.preventDefault();
    if (!title.trim()) return;
    const page = await create.mutateAsync({
      spaceId,
      title: title.trim(),
      parentId,
    });
    setTitle("");
    await navigate({
      to: "/spaces/$spaceId/pages/$pageId",
      params: { spaceId, pageId: page.id },
    });
  }

  if (space.isPending) return <LoadingState label="Loading space…" />;
  if (space.isError)
    return (
      <ErrorState>
        {space.error instanceof Error
          ? space.error.message
          : "Could not load this space."}
      </ErrorState>
    );

  const tree = pageTree(pages.data ?? []);
  const allPages = pages.data ?? [];
  const mutationError = create.error ?? remove.error ?? move.error;

  function startRename(page: PageRecord) {
    setRenamingId(page.id);
    setRenameValue(page.title);
  }

  function commitRename(page: PageRecord) {
    const next = renameValue.trim();
    setRenamingId(null);
    if (!next || next === page.title) return;
    move.mutate({
      spaceId,
      pageId: page.id,
      title: next,
      expectedRevision: page.revision,
    });
  }

  function onMove(page: PageRecord, nextParentId: string | null) {
    setMovingId(null);
    if (nextParentId === page.parentId) return;
    move.mutate({
      spaceId,
      pageId: page.id,
      parentId: nextParentId,
      expectedRevision: page.revision,
    });
  }

  return (
    <>
      <section aria-label="Pages" className="mt-8">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="font-bold text-lg">Pages</h2>
          <div
            aria-label="Page layout"
            className="flex items-center rounded-lg border border-border p-0.5"
            role="toolbar"
          >
            <Button
              size="xs"
              variant={view === "list" ? "secondary" : "ghost"}
              aria-pressed={view === "list"}
              onClick={() => setView("list")}
            >
              <IconList />
              List
            </Button>
            <Button
              size="xs"
              variant={view === "grid" ? "secondary" : "ghost"}
              aria-pressed={view === "grid"}
              onClick={() => setView("grid")}
            >
              <IconGridDots />
              Grid
            </Button>
          </div>
        </div>
        <form
          className="mt-3 flex flex-wrap items-center gap-2"
          onSubmit={onCreate}
        >
          <Input
            aria-label="New page title"
            className="w-64"
            maxLength={160}
            value={title}
            onChange={(event) => setTitle(event.target.value)}
            placeholder="Page title"
          />
          <select
            aria-label="Parent page"
            className="h-9 rounded-lg border border-input bg-transparent px-2 text-sm"
            value={parentId ?? ""}
            onChange={(event) => setParentId(event.target.value || null)}
          >
            <option value="">Top level</option>
            {allPages.map((page) => (
              <option key={page.id} value={page.id}>
                {page.title}
              </option>
            ))}
          </select>
          <Button type="submit" disabled={create.isPending || !title.trim()}>
            <IconPlus />
            New page
          </Button>
        </form>
        {mutationError ? (
          <ErrorState className="mt-2">
            {mutationError instanceof Error
              ? mutationError.message
              : "That page change could not be saved."}
          </ErrorState>
        ) : null}

        {pages.isPending ? (
          <LoadingState className="mt-4" label="Loading pages…" />
        ) : pages.isError ? (
          <ErrorState className="mt-4">
            {pages.error instanceof Error
              ? pages.error.message
              : "Could not load pages."}
          </ErrorState>
        ) : tree.length === 0 ? (
          <p className="mt-3 text-muted-foreground text-sm">
            No pages yet. Create one above to start writing.
          </p>
        ) : view === "list" ? (
          <div className="mt-4 overflow-hidden rounded-lg border border-border bg-card dark:border-transparent">
            <PageTree
              nodes={tree}
              spaceId={spaceId}
              renamingId={renamingId}
              renameValue={renameValue}
              movingId={movingId}
              allPages={allPages}
              onRenameStart={startRename}
              onRenameChange={setRenameValue}
              onRenameCommit={commitRename}
              onRenameCancel={() => setRenamingId(null)}
              onMoveOpen={(page) => setMovingId(page.id)}
              onMove={onMove}
              onDelete={(page) => remove.mutate({ spaceId, pageId: page.id })}
            />
          </div>
        ) : (
          <PageGrid
            pages={allPages}
            spaceId={spaceId}
            onRenameStart={startRename}
            onDelete={(page) => remove.mutate({ spaceId, pageId: page.id })}
          />
        )}
      </section>
      <SpaceKnowledgeSearch spaceId={spaceId} />
      <SpaceFiles spaceId={spaceId} />
    </>
  );
}

function PageTree({
  nodes,
  spaceId,
  renamingId,
  renameValue,
  movingId,
  allPages,
  onRenameStart,
  onRenameChange,
  onRenameCommit,
  onRenameCancel,
  onMoveOpen,
  onMove,
  onDelete,
  depth = 0,
}: {
  nodes: ReturnType<typeof pageTree>;
  spaceId: string;
  renamingId: string | null;
  renameValue: string;
  movingId: string | null;
  allPages: PageRecord[];
  onRenameStart: (page: PageRecord) => void;
  onRenameChange: (value: string) => void;
  onRenameCommit: (page: PageRecord) => void;
  onRenameCancel: () => void;
  onMoveOpen: (page: PageRecord) => void;
  onMove: (page: PageRecord, nextParentId: string | null) => void;
  onDelete: (page: PageRecord) => void;
  depth?: number;
}) {
  return (
    <>
      {nodes.map((node, index) => (
        <div key={node.page.id}>
          {index > 0 || depth > 0 ? <Separator /> : null}
          <Item size="sm" style={{ paddingLeft: 12 + depth * 20 }}>
            <ItemContent>
              {renamingId === node.page.id ? (
                <form
                  className="flex items-center gap-2"
                  onSubmit={(event) => {
                    event.preventDefault();
                    onRenameCommit(node.page);
                  }}
                >
                  <Input
                    aria-label={`Rename ${node.page.title}`}
                    className="h-7 max-w-xs"
                    maxLength={160}
                    autoFocus
                    value={renameValue}
                    onChange={(event) => onRenameChange(event.target.value)}
                    onKeyDown={(event) => {
                      if (event.key === "Escape") onRenameCancel();
                    }}
                  />
                  <Button type="submit" size="xs" variant="outline">
                    Rename
                  </Button>
                  <Button
                    type="button"
                    size="xs"
                    variant="ghost"
                    onClick={onRenameCancel}
                  >
                    Cancel
                  </Button>
                </form>
              ) : (
                <ItemTitle>
                  <Link
                    className="hover:underline"
                    to="/spaces/$spaceId/pages/$pageId"
                    params={{ spaceId, pageId: node.page.id }}
                  >
                    {node.page.title}
                  </Link>
                  {node.page.parentId ? (
                    <span className="ml-2 text-muted-foreground text-xs">
                      subpage
                    </span>
                  ) : null}
                </ItemTitle>
              )}
              {node.page.content ? (
                <ItemDescription>
                  {node.page.content.replace(/\s+/g, " ").slice(0, 120)}
                </ItemDescription>
              ) : null}
              {movingId === node.page.id ? (
                <select
                  aria-label={`Move ${node.page.title} under`}
                  className="mt-1 h-7 max-w-xs rounded-md border border-input bg-transparent px-2 text-xs"
                  value={node.page.parentId ?? ""}
                  onChange={(event) =>
                    onMove(node.page, event.target.value || null)
                  }
                >
                  <option value="">Top level</option>
                  {allPages
                    .filter((candidate) => candidate.id !== node.page.id)
                    .map((candidate) => (
                      <option key={candidate.id} value={candidate.id}>
                        {candidate.title}
                      </option>
                    ))}
                </select>
              ) : null}
            </ItemContent>
            <ItemActions>
              <Button
                size="icon-sm"
                variant="ghost"
                aria-label={`Rename ${node.page.title}`}
                onClick={() => onRenameStart(node.page)}
              >
                <IconPencil />
              </Button>
              <Button
                size="icon-sm"
                variant="ghost"
                aria-label={`Move ${node.page.title}`}
                onClick={() => onMoveOpen(node.page)}
              >
                <IconDots />
              </Button>
              <Button
                size="icon-sm"
                variant="ghost"
                aria-label={`Delete ${node.page.title}`}
                onClick={() => onDelete(node.page)}
              >
                <IconTrash />
              </Button>
            </ItemActions>
          </Item>
          {node.children.length > 0 ? (
            <PageTree
              nodes={node.children}
              spaceId={spaceId}
              renamingId={renamingId}
              renameValue={renameValue}
              movingId={movingId}
              allPages={allPages}
              onRenameStart={onRenameStart}
              onRenameChange={onRenameChange}
              onRenameCommit={onRenameCommit}
              onRenameCancel={onRenameCancel}
              onMoveOpen={onMoveOpen}
              onMove={onMove}
              onDelete={onDelete}
              depth={depth + 1}
            />
          ) : null}
        </div>
      ))}
    </>
  );
}

function PageGrid({
  pages,
  spaceId,
  onRenameStart,
  onDelete,
}: {
  pages: PageRecord[];
  spaceId: string;
  onRenameStart: (page: PageRecord) => void;
  onDelete: (page: PageRecord) => void;
}) {
  return (
    <ul
      aria-label="Page cards"
      className="mt-4 grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3"
    >
      {pages.map((page) => (
        <li
          key={page.id}
          className="flex flex-col gap-2 rounded-lg border border-border bg-card p-3 dark:border-transparent"
        >
          <Link
            className="font-medium hover:underline"
            to="/spaces/$spaceId/pages/$pageId"
            params={{ spaceId, pageId: page.id }}
          >
            {page.title}
          </Link>
          <p className="line-clamp-3 text-muted-foreground text-xs">
            {page.content.replace(/\s+/g, " ").slice(0, 160) || "Empty page"}
          </p>
          <div className="mt-auto flex items-center gap-1">
            <span className="text-muted-foreground text-xs">
              rev {page.revision}
            </span>
            <Button
              size="icon-sm"
              variant="ghost"
              className="ml-auto"
              aria-label={`Rename ${page.title}`}
              onClick={() => onRenameStart(page)}
            >
              <IconPencil />
            </Button>
            <Button
              size="icon-sm"
              variant="ghost"
              aria-label={`Delete ${page.title}`}
              onClick={() => onDelete(page)}
            >
              <IconTrash />
            </Button>
          </div>
        </li>
      ))}
    </ul>
  );
}
