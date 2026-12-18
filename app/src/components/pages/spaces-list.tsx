import { IconPlus, IconTrash } from "@tabler/icons-react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useState } from "react";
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
  ItemTitle,
} from "@/components/ui/item";
import { Separator } from "@/components/ui/separator";
import { ErrorState, LoadingState } from "@/components/ui/states";
import {
  createSpaceMutationOptions,
  deleteSpaceMutationOptions,
} from "@/lib/pages/mutations";
import { spacesQueryOptions } from "@/lib/pages/queries";
import { queryClient } from "@/query-client";

/** Spaces library: every space the person owns, with create and delete. */
export function SpacesList() {
  const spaces = useQuery(spacesQueryOptions());
  const create = useMutation(createSpaceMutationOptions(queryClient));
  const remove = useMutation(deleteSpaceMutationOptions(queryClient));
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");

  async function onCreate(event: React.FormEvent) {
    event.preventDefault();
    if (!name.trim()) return;
    await create.mutateAsync({
      name: name.trim(),
      description: description.trim(),
    });
    setName("");
    setDescription("");
  }

  return (
    <PageSection
      title="Your spaces"
      description="Working documents live in a space. Open one to browse its pages and PDFs."
    >
      <form className="mt-4 flex flex-wrap items-end gap-2" onSubmit={onCreate}>
        <div className="flex flex-col gap-1">
          <label className="text-muted-foreground text-xs" htmlFor="space-name">
            Space name
          </label>
          <Input
            id="space-name"
            className="w-56"
            maxLength={60}
            value={name}
            onChange={(event) => setName(event.target.value)}
            placeholder="Everyday"
          />
        </div>
        <div className="flex flex-col gap-1">
          <label
            className="text-muted-foreground text-xs"
            htmlFor="space-description"
          >
            Description
          </label>
          <Input
            id="space-description"
            className="w-72"
            maxLength={500}
            value={description}
            onChange={(event) => setDescription(event.target.value)}
            placeholder="What belongs here"
          />
        </div>
        <Button type="submit" disabled={create.isPending || !name.trim()}>
          <IconPlus />
          New space
        </Button>
      </form>
      {create.isError ? (
        <ErrorState className="mt-2">
          {create.error instanceof Error
            ? create.error.message
            : "Could not create that space."}
        </ErrorState>
      ) : null}

      {spaces.isPending ? (
        <LoadingState className="mt-6" label="Loading spaces…" />
      ) : spaces.isError ? (
        <ErrorState className="mt-6">
          {spaces.error instanceof Error
            ? spaces.error.message
            : "Could not load your spaces."}
        </ErrorState>
      ) : spaces.data.length === 0 ? (
        <PageEmpty>No spaces yet. Create one above to start writing.</PageEmpty>
      ) : (
        <PageRows>
          {spaces.data.map((space, index) => (
            <div key={space.id}>
              {index > 0 ? <Separator /> : null}
              <Item size="sm">
                <ItemContent>
                  <ItemTitle>
                    <Link
                      className="hover:underline"
                      to="/spaces/$spaceId"
                      params={{ spaceId: space.id }}
                    >
                      {space.name}
                    </Link>
                  </ItemTitle>
                  {space.description ? (
                    <ItemDescription>{space.description}</ItemDescription>
                  ) : null}
                </ItemContent>
                <ItemActions>
                  <Button
                    size="icon-sm"
                    variant="ghost"
                    aria-label={`Delete ${space.name}`}
                    disabled={remove.isPending}
                    onClick={() => remove.mutate(space.id)}
                  >
                    <IconTrash />
                  </Button>
                </ItemActions>
              </Item>
            </div>
          ))}
        </PageRows>
      )}
    </PageSection>
  );
}
