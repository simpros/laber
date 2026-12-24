import { ValidationError } from "../../errors";
import type { BackupRecipe, RecipeMeta } from "../types";
import { containerFilesRecipe } from "./container-files";
import { execExportRecipe } from "./exec-export";
import { sqliteRecipe } from "./sqlite";
import { volumeArchiveRecipe } from "./volume-archive";

const recipes = new Map<string, BackupRecipe>();

function register(recipe: BackupRecipe) {
  recipes.set(recipe.kind, recipe);
}

register(containerFilesRecipe);
register(execExportRecipe);
register(volumeArchiveRecipe);
register(sqliteRecipe);

export function listRecipes(): RecipeMeta[] {
  return Array.from(recipes.values()).map((recipe) => ({
    kind: recipe.kind,
    label: recipe.label,
    description: recipe.description,
    fields: recipe.fields,
  }));
}

export function getRecipe(kind: string): BackupRecipe {
  const recipe = recipes.get(kind);
  if (!recipe) {
    throw new ValidationError(
      `Unknown backup recipe: ${JSON.stringify(kind)}`
    );
  }
  return recipe;
}

export function validateRecipeConfig(
  kind: string,
  config: unknown
): unknown {
  return getRecipe(kind).parseConfig(config);
}
