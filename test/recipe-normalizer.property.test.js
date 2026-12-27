import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fc from 'fast-check';
import { normalizeRecipe, parseRecipeHtml } from '../src/recipe-normalizer.js';

const URL = 'https://example.com/pie';
const OPTIONS = { seed: 5, numRuns: 1000 };

// "<" is escaped so that a generated "</script>" can't end the script early
const page = (jsonLd) =>
  `<script type="application/ld+json">${JSON.stringify(jsonLd).replaceAll('<', '\\u003c')}</script>`;

// Text made of the pieces the parser treats specially, which fc.string() would rarely produce
const trickyText = fc.array(fc.oneof(
  fc.constantFrom('<', '>', '</', '<b>', '<!--', '&', ';', '&amp;', '&lt;', '&#', '&#x', '&#0;', '&#32;', '&#xD800;',
    '&#99999999;', '&frac12;', '&nbsp;', ' ', '\n', '1.', '-', '- ', '•', '|', 'Ingredients\n', 'Steps:\n', '1 egg'),
  fc.string(),
), { maxLength: 8 }).map(parts => parts.join(''));

const json = fc.oneof(trickyText, fc.jsonValue({ maxDepth: 3 }));
const step = fc.record({ '@type': fc.constantFrom('HowToStep', 'HowToSection'), text: json, itemListElement: json }, { requiredKeys: [] });
const list = (item) => fc.array(fc.oneof(json, item), { maxLength: 4 });
const steps = fc.oneof(json, list(step), list(fc.record({ itemListElement: list(step) })));

const schemaRecipe = fc.record({
  '@type': fc.constantFrom('Recipe', ['Recipe'], ['Thing', 'Recipe']),
  name: json,
  description: json,
  recipeIngredient: fc.oneof(json, list(json)),
  recipeInstructions: steps,
  prepTime: json,
  cookTime: json,
  recipeYield: json,
}, { requiredKeys: ['@type'] });

const recipeObject = fc.record({
  name: json,
  ingredients: fc.oneof(json, list(fc.record({ rawIngredient: json, quantity: json, name: json, note: json }, { requiredKeys: [] }))),
  preparationSteps: json,
  steps: fc.oneof(json, list(json)),
  instructions: json,
  note: json,
  description: json,
  source: json,
  prepTime: json,
  cookTime: json,
  servings: json,
}, { requiredKeys: [] });

function assertValidRecipe(recipe) {
  const isText = (value) => typeof value === 'string' && value.trim() !== '';
  assert.ok(isText(recipe.name), 'name is a non-empty string');
  assert.ok(recipe.ingredients.every(i => isText(i.rawIngredient)), 'ingredients are non-empty strings');
  assert.ok(recipe.preparationSteps.every(isText), 'steps are non-empty strings');
  for (const field of ['note', 'sourceName', 'prepTime', 'cookTime', 'servings']) {
    assert.ok(recipe[field] === null || isText(recipe[field]), `${field} is null or a non-empty string`);
  }
}

// Returns a valid recipe, or throws the documented error
function assertParses(html) {
  let recipe;
  try {
    recipe = parseRecipeHtml(html, URL);
  } catch (error) {
    assert.match(error.message, /^Could not extract recipe from /);
    return;
  }
  assertValidRecipe(recipe);
}

const ingredient = (text) =>
  parseRecipeHtml(page({ '@type': 'Recipe', name: 'Pie', recipeIngredient: [text] }), URL).ingredients[0]?.rawIngredient;

describe('Recipe Normalizer properties', () => {
  it('handles any JSON value in the schema.org fields', () => {
    fc.assert(fc.property(schemaRecipe, json, (recipe, other) => {
      assertParses(page(recipe));
      assertParses(page([other, recipe]));
      assertParses(page({ '@graph': [other, recipe] }));
    }), OPTIONS);
  });

  it('always extracts a schema.org recipe that has a usable name', () => {
    fc.assert(fc.property(schemaRecipe, json, (recipe, other) => {
      const html = page({ '@graph': [other, { ...recipe, name: 'Pie' }] });
      assert.equal(parseRecipeHtml(html, URL).name, 'Pie');
    }), OPTIONS);
  });

  it('handles any JSON document', () => {
    fc.assert(fc.property(json, (value) => assertParses(page(value))), OPTIONS);
  });

  it('handles any text in heuristically parsed HTML', () => {
    fc.assert(fc.property(trickyText, trickyText, trickyText, (title, item, direction) => {
      assertParses(`<title>${title}</title><li class="ingredient">${item}</li><li class="step">${direction}</li>`);
      assertParses(title + item + direction);
    }), OPTIONS);
  });

  it('handles any recipe text', async () => {
    await fc.assert(fc.asyncProperty(trickyText.filter(Boolean), async (text) => {
      let recipe;
      try {
        recipe = await normalizeRecipe({ text });
      } catch (error) {
        assert.equal(error.message, 'Empty recipe text provided');
        return;
      }
      assertValidRecipe(recipe);
    }), OPTIONS);
  });

  it('handles any recipe object', async () => {
    await fc.assert(fc.asyncProperty(recipeObject, async (recipe) => {
      assertValidRecipe(await normalizeRecipe({ recipe }));
    }), OPTIONS);
  });

  it('decodes any numeric entity to its character', () => {
    // Below U+00A0 are the specials (<, &), controls and Windows-1252 remaps, which have example tests
    const character = fc.integer({ min: 0xa0, max: 0x10ffff })
      .filter(code => code < 0xd800 || code > 0xdfff)
      .map(code => String.fromCodePoint(code))
      .filter(char => char.trim() !== '');
    fc.assert(fc.property(character, (char) => {
      const code = char.codePointAt(0);
      assert.equal(ingredient(`&#${code}; cup`), `${char} cup`);
      assert.equal(ingredient(`&#x${code.toString(16)}; cup`), `${char} cup`);
    }), OPTIONS);
  });

  it('keeps text that has no tags or entities', () => {
    fc.assert(fc.property(fc.string(), (text) => {
      const plain = text.replace(/&/g, '').replace(/<(?=[a-z/!?])/gi, '');
      const expected = plain.replace(/\s+/g, ' ').trim();
      assert.equal(ingredient(plain) ?? '', expected);
    }), OPTIONS);
  });

  it('converts any ISO 8601 day/hour/minute duration to minutes', () => {
    const part = fc.nat({ max: 99 });
    fc.assert(fc.property(part, part, part, (days, hours, minutes) => {
      const total = (days * 24 + hours) * 60 + minutes;
      const html = page({ '@type': 'Recipe', name: 'Pie', cookTime: `P${days}DT${hours}H${minutes}M` });
      assert.equal(parseRecipeHtml(html, URL).cookTime, total > 0 ? `${total} min` : null);
    }), OPTIONS);
  });
});
