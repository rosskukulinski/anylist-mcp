/**
 * Regression test: recipes parsed by the normalizer have times like "90 min",
 * but AnyList's schema only accepts integers (in seconds), so saving them threw
 * "Illegal value for cookTime".
 */
import { test, mock, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import AnyList from '../anylist-js/lib/index.js';
import Recipe from '../anylist-js/lib/recipe.js';
import AnyListClient from '../src/anylist-client.js';
import { parseRecipeHtml } from '../src/recipe-normalizer.js';

afterEach(() => mock.restoreAll());

// Returns the recipe as encoded with AnyList's real schema, without sending it
async function createAndEncode(fields) {
  let encoded;
  mock.method(Recipe.prototype, 'save', async function () {
    encoded = this._encode();
  });
  const client = new AnyListClient();
  client.client = new AnyList({ email: 'test@example.com', password: 'pw', credentialsFile: null });
  client.client.recipeDataId = 'recipe-data-id';
  await client.createRecipe(fields);
  return encoded;
}

test('createRecipe() saves the times of a recipe parsed from a page in seconds', async () => {
  const jsonLd = { '@type': 'Recipe', name: 'Pie', prepTime: 'PT15M', cookTime: 'P0DT1H30M' };
  const html = `<script type="application/ld+json">${JSON.stringify(jsonLd)}</script>`;
  const saved = await createAndEncode(parseRecipeHtml(html, 'https://example.com/pie'));
  assert.equal(saved.prepTime, 15 * 60);
  assert.equal(saved.cookTime, 90 * 60);
});

test('createRecipe() saves numeric times unchanged', async () => {
  const saved = await createAndEncode({ name: 'Pie', prepTime: 15, cookTime: 90 });
  assert.equal(saved.prepTime, 15);
  assert.equal(saved.cookTime, 90);
});

test('createRecipe() rejects times it cannot convert instead of guessing', async () => {
  await assert.rejects(createAndEncode({ name: 'Pie', cookTime: '1 hour' }), /Illegal value for cookTime/);
});
