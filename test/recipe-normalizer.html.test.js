import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { normalizeRecipe, parseRecipeHtml } from '../src/recipe-normalizer.js';

const URL = 'https://www.example.com/pie';

const page = (jsonLd) => `<html><head><script type="application/ld+json">${JSON.stringify(jsonLd)}</script></head></html>`;
const recipe = (fields) => ({ '@type': 'Recipe', name: 'Pie', ...fields });
const parse = (fields) => parseRecipeHtml(page(recipe(fields)), URL);
const ingredient = (text) => parse({ recipeIngredient: [text] }).ingredients[0]?.rawIngredient;

describe('parseRecipeHtml', () => {
  describe('JSON-LD', () => {
    it('extracts every field', () => {
      const result = parse({
        description: 'A <b>good</b> pie',
        recipeIngredient: ['2 cups flour', '1 egg'],
        recipeInstructions: [{ '@type': 'HowToStep', text: 'Mix' }, 'Bake'],
        prepTime: 'PT15M',
        cookTime: 'PT1H30M',
        recipeYield: ['8', '8 slices'],
      });
      assert.deepEqual(result, {
        name: 'Pie',
        ingredients: [{ rawIngredient: '2 cups flour' }, { rawIngredient: '1 egg' }],
        preparationSteps: ['Mix', 'Bake'],
        note: 'A good pie',
        sourceName: 'example.com',
        sourceUrl: URL,
        prepTime: '15 min',
        cookTime: '90 min',
        servings: '8',
      });
    });

    it('finds a recipe in @graph', () => {
      const html = page({ '@graph': [{ '@type': 'WebPage' }, recipe({ '@type': ['Recipe', 'NewsArticle'] })] });
      assert.equal(parseRecipeHtml(html, URL).name, 'Pie');
    });

    it('finds a recipe in a top-level array', () => {
      assert.equal(parseRecipeHtml(page([{ '@type': 'WebPage' }, recipe()]), URL).name, 'Pie');
    });

    it('skips null entries before the recipe', () => {
      assert.equal(parseRecipeHtml(page({ '@graph': [null, recipe()] }), URL).name, 'Pie');
      assert.equal(parseRecipeHtml(page([null, recipe()]), URL).name, 'Pie');
    });

    it('skips scripts that are invalid JSON or not a recipe', () => {
      const html = '<script type="application/ld+json">{oops</script>' + page(null) + page({ '@type': 'WebPage' }) + page(recipe());
      assert.equal(parseRecipeHtml(html, URL).name, 'Pie');
    });

    it('flattens HowToSection and other step lists', () => {
      const result = parse({
        recipeInstructions: [
          { '@type': 'HowToSection', name: 'Crust', itemListElement: [{ '@type': 'HowToStep', text: 'Roll' }, null, 'Chill'] },
          { '@type': 'ItemList', itemListElement: [{ text: 'Fill' }] },
        ],
      });
      assert.deepEqual(result.preparationSteps, ['Roll', 'Chill', 'Fill']);
    });

    it('splits string instructions on newlines', () => {
      assert.deepEqual(parse({ recipeInstructions: 'Mix\n\nBake' }).preparationSteps, ['Mix', 'Bake']);
    });

    it('skips null instructions', () => {
      assert.deepEqual(parse({ recipeInstructions: [null, 'Bake it well'] }).preparationSteps, ['Bake it well']);
    });

    it('accepts numbers and arrays where text is expected', () => {
      const result = parse({ name: 42, description: ['Sweet', 'and sour'], recipeInstructions: [{ text: 7 }], recipeYield: 4 });
      assert.equal(result.name, '42');
      assert.equal(result.note, 'Sweet and sour');
      assert.deepEqual(result.preparationSteps, ['7']);
      assert.equal(result.servings, '4');
    });

    it('drops values that have no text instead of stringifying them', () => {
      const result = parse({ recipeIngredient: [null, {}, '1 egg'], recipeYield: [] });
      assert.deepEqual(result.ingredients, [{ rawIngredient: '1 egg' }]);
      assert.equal(result.servings, null);
    });

    for (const [iso, expected] of [
      ['P0DT1H30M', '90 min'],
      ['P0Y0M0DT0H35M0.000S', '35 min'],
      ['P1DT2H', '1560 min'],
      ['P1D', '1440 min'],
      ['PT0M', null],
      ['P1M', null],
      ['1 hour', null],
    ]) {
      it(`parses duration ${iso} as ${expected}`, () => {
        assert.equal(parse({ prepTime: iso }).prepTime, expected);
      });
    }
  });

  describe('entities and tags', () => {
    for (const [input, expected] of [
      ['&#189; cup sugar', '½ cup sugar'],
      ['&frac12; cup milk', '½ cup milk'],
      ['&#x00BD; cup oil', '½ cup oil'],
      ['&amp;frac12; cup milk', '½ cup milk'],
      ['1&#150;2 cups', '1–2 cups'],
      ['cr&egrave;me fra&icirc;che &amp; jalape&ntilde;o', 'crème fraîche & jalapeño'],
      ['1&#160;cup&nbsp;flour&#13;', '1 cup flour'],
      ['salt&#0; &#xD800;&#x110000;&#99999999999;', 'salt'],
      ['&bogus; &constructor; &xacute;', '&bogus; &constructor; &xacute;'],
      ['bake if temp < 5 and > 3 ok', 'bake if temp < 5 and > 3 ok'],
      ['temp &lt; 5 and &gt; 3', 'temp < 5 and > 3'],
      ['<a href="/x">1 egg</a><br/><!-- ad -->', '1 egg'],
      ['&lt;b&gt;1 egg&lt;/b&gt;', '1 egg'],
    ]) {
      it(`cleans ${input}`, () => assert.equal(ingredient(input), expected));
    }
  });

  describe('HTML heuristics', () => {
    it('reads the title, ingredients and steps from class names', () => {
      const result = parseRecipeHtml(`
        <h1 class="t">Apple <em>Pie</em></h1>
        <li class="recipe-ingredient">&#189; cup sugar</li>
        <li class="recipe-ingredient">butter if temp < 5 and > 3</li>
        <li class="recipe-step">Bake until golden</li>`, URL);
      assert.equal(result.name, 'Apple Pie');
      assert.deepEqual(result.ingredients.map(i => i.rawIngredient), ['½ cup sugar', 'butter if temp < 5 and > 3']);
      assert.deepEqual(result.preparationSteps, ['Bake until golden']);
      assert.equal(result.sourceName, 'example.com');
    });

    it('uses <title> without the site name, and generic class names', () => {
      const result = parseRecipeHtml(`
        <title>Apple Pie - Some Blog</title>
        <p class="my-ingredients">2 apples</p>
        <p class="directions">Bake until golden</p>`, URL);
      assert.equal(result.name, 'Apple Pie');
      assert.equal(result.ingredients[0].rawIngredient, '2 apples');
      assert.deepEqual(result.preparationSteps, ['Bake until golden']);
    });

    it('is used when the JSON-LD recipe has no name', () => {
      const html = page(recipe({ name: null })) + '<p class="ingredient">2 apples</p>';
      const result = parseRecipeHtml(html, 'not a url');
      assert.equal(result.name, 'Untitled Recipe');
      assert.equal(result.sourceName, null);
    });

    it('throws when there is no recipe', () => {
      assert.throws(() => parseRecipeHtml('<h1>About us</h1>', URL), /Could not extract recipe from https:\/\/www\.example\.com\/pie/);
    });
  });
});

describe('normalizeRecipe({ url })', () => {
  it('fetches and parses the page', async () => {
    const server = http.createServer((req, res) => res.end(page(recipe())));
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    try {
      const url = `http://127.0.0.1:${server.address().port}/`;
      const result = await normalizeRecipe({ url });
      assert.equal(result.name, 'Pie');
      assert.equal(result.sourceUrl, url);
    } finally {
      server.closeAllConnections();
      server.close();
    }
  });
});

describe('normalizeRecipe({ recipe })', () => {
  it('skips null and reads numeric fields', async () => {
    const result = await normalizeRecipe({
      recipe: { name: 42, ingredients: [null, { quantity: 2, name: 'eggs' }], steps: [null, 'Mix'], servings: 4 },
    });
    assert.equal(result.name, '42');
    assert.deepEqual(result.ingredients, [{ rawIngredient: '2 eggs' }]);
    assert.deepEqual(result.preparationSteps, ['Mix']);
    assert.equal(result.servings, '4');
  });
});
