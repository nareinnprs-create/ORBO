import { IconPlus, IconTrash } from "@tabler/icons-react";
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
} from "@/lib/pages/mutations";
import {
  type PageRecord,
  pagesQueryOptions,
  pageTree,
  spaceQueryOptions,
} from "@/lib/pages/queries";
import { queryClient } from "@/query-client";
import { SpaceFiles } from "./space-files";

/** Space home: nested page outline with create/delete, plus the space's PDFs. */
export function SpaceDetail({ spaceId }: { spaceId: string }) {
  const space = useQuery(spaceQueryOptions(spaceId));
  const pages = useQuery(pagesQueryOptions(spaceId));
  const create = useMutation(createPageMutationOptions(queryClient));
  const remove = useMutation(deletePageMutationOptions(queryClient));
  const navigate = useNavigate();
  const [title, setTitle] = useState("");
  const [parentId, setParentId] = useState<string | null>(null);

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

  return (
    <>
      <section aria-label="Pages" className="mt-8">
        <h2 className="font-bold text-lg">Pages</h2>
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
            {(pages.data ?? []).map((page) => (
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
        {create.isError ? (
          <ErrorState className="mt-2">
            {create.error instanceof Error
              ? create.error.message
              : "Could not create that page."}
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
        ) : (
          <div className="mt-4 overflow-hidden rounded-lg border border-border bg-card dark:border-transparent">
            <PageTree
              nodes={tree}
              spaceId={spaceId}
              onDelete={(page) => remove.mutate({ spaceId, pageId: page.id })}
            />
          </div>
        )}
      </section>
      <SpaceFiles spaceId={spaceId} />
    </>
  );
}

function PageTree({
  nodes,
  spaceId,
  onDelete,
  depth = 0,
}: {
  nodes: ReturnType<typeof pageTree>;
  spaceId: string;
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
              <ItemTitle>
                <Link
                  className="hover:underline"
                  to="/spaces/$spaceId/pages/$pageId"
                  params={{ spaceId, pageId: node.page.id }}
                >
                  {node.page.title}
                </Link>
              </ItemTitle>
              {node.page.content ? (
                <ItemDescription>
                  {node.page.content.replace(/\s+/g, " ").slice(0, 120)}
                </ItemDescription>
              ) : null}
            </ItemContent>
            <ItemActions>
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
              onDelete={onDelete}
              depth={depth + 1}
            />
          ) : null}
        </div>
      ))}
    </>
  );
}
