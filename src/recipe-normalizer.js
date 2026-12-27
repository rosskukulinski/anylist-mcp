import https from 'node:https';
import http from 'node:http';

/**
 * Normalize a recipe from various input types into AnyList-compatible format.
 * @param {Object} input - { url?: string, text?: string, recipe?: object }
 * @returns {Promise<Object>} Normalized recipe object
 */
export async function normalizeRecipe(input) {
  if (!input || (!input.url && !input.text && !input.recipe)) {
    throw new Error('normalizeRecipe requires at least one of: url, text, recipe');
  }

  if (input.url) {
    return await normalizeFromUrl(input.url);
  }
  if (input.text) {
    return normalizeFromText(input.text);
  }
  if (input.recipe) {
    return normalizeFromObject(input.recipe);
  }
}

// ===== URL Parsing =====

async function fetchHtml(url) {
  return new Promise((resolve, reject) => {
    const client = url.startsWith('https') ? https : http;
    const req = client.get(url, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
        'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'Accept-Language': 'en-US,en;q=0.9',
      },
      timeout: 15000,
    }, (res) => {
      // Follow redirects
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        const redirectUrl = new URL(res.headers.location, url).href;
        fetchHtml(redirectUrl).then(resolve).catch(reject);
        return;
      }
      if (res.statusCode !== 200) {
        reject(new Error(`HTTP ${res.statusCode} fetching ${url}`));
        return;
      }
      let data = '';
      res.setEncoding('utf8');
      res.on('data', chunk => data += chunk);
      res.on('end', () => resolve(data));
      res.on('error', reject);
    });
    req.on('error', reject);
    req.on('timeout', () => { req.destroy(); reject(new Error('Request timed out')); });
  });
}

async function normalizeFromUrl(url) {
  return parseRecipeHtml(await fetchHtml(url), url);
}

/**
 * Extract a recipe from a page's HTML. Pure: does no network access.
 * @param {string} html
 * @param {string} url - Where the HTML came from; recorded as the recipe's source
 * @returns {Object} Normalized recipe object
 * @throws {Error} "Could not extract recipe from ..." if the page has no recognizable recipe
 */
export function parseRecipeHtml(html, url) {
  // 1. Try JSON-LD
  const jsonLd = extractJsonLd(html);
  if (jsonLd) {
    const recipe = parseSchemaRecipe(jsonLd, url);
    if (recipe) return recipe;
  }

  // 2. Try heuristic HTML parsing
  const heuristic = parseHeuristicHtml(html, url);
  if (heuristic && heuristic.name && (heuristic.ingredients.length > 0 || heuristic.preparationSteps.length > 0)) {
    return heuristic;
  }

  throw new Error(`Could not extract recipe from ${url}. No structured data or recognizable recipe pattern found.`);
}

function isSchemaRecipe(item) {
  const type = item?.['@type'];
  return type === 'Recipe' || (Array.isArray(type) && type.includes('Recipe'));
}

function extractJsonLd(html) {
  const scriptRegex = /<script[^>]*type\s*=\s*["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi;
  let match;
  while ((match = scriptRegex.exec(html)) !== null) {
    try {
      let data = JSON.parse(match[1].trim());
      // Handle @graph arrays
      if (data['@graph'] && Array.isArray(data['@graph'])) {
        const recipe = data['@graph'].find(isSchemaRecipe);
        if (recipe) return recipe;
      }
      // Handle arrays
      if (Array.isArray(data)) {
        const recipe = data.find(isSchemaRecipe);
        if (recipe) return recipe;
      }
      // Direct recipe
      if (isSchemaRecipe(data)) {
        return data;
      }
    } catch {
      // Invalid JSON, skip
    }
  }
  return null;
}

function parseSchemaRecipe(schema, sourceUrl) {
  const name = cleanText(schema.name);
  if (!name) return null;

  const ingredients = parseSchemaIngredients(schema.recipeIngredient);
  const steps = parseSchemaSteps(schema.recipeInstructions);

  return {
    name,
    ingredients,
    preparationSteps: steps,
    note: cleanText(schema.description) || null,
    sourceName: extractDomain(sourceUrl),
    sourceUrl,
    prepTime: parseDuration(schema.prepTime) || null,
    cookTime: parseDuration(schema.cookTime) || null,
    servings: parseServings(schema.recipeYield) || null,
  };
}

function parseSchemaIngredients(recipeIngredient) {
  if (!recipeIngredient) return [];
  if (!Array.isArray(recipeIngredient)) recipeIngredient = [recipeIngredient];
  return recipeIngredient.map(i => ({ rawIngredient: cleanText(i) })).filter(i => i.rawIngredient);
}

function stepText(step) {
  return cleanText(typeof step === 'string' ? step : step?.text);
}

function parseSchemaSteps(instructions) {
  if (!instructions) return [];
  if (typeof instructions === 'string') {
    return instructions.split(/\n+/).map(s => cleanText(s)).filter(Boolean);
  }
  if (!Array.isArray(instructions)) instructions = [instructions];

  const steps = [];
  for (const item of instructions) {
    const text = stepText(item);
    if (text) {
      steps.push(text);
    } else if (Array.isArray(item?.itemListElement)) {
      // HowToSection, ItemList, etc.
      steps.push(...item.itemListElement.map(stepText));
    }
  }
  return steps.filter(Boolean);
}

function parseDuration(iso) {
  if (!iso || typeof iso !== 'string') return null;
  // Years and months have no fixed length, so they are only accepted when zero
  const match = iso.match(/P(?=[\dT])(?:0+Y)?(?:0+M)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?)?/i);
  if (!match) return null;
  const days = parseInt(match[1] || '0', 10);
  const hours = parseInt(match[2] || '0', 10);
  const minutes = parseInt(match[3] || '0', 10);
  const total = (days * 24 + hours) * 60 + minutes;
  return total > 0 ? `${total} min` : null;
}

function parseServings(recipeYield) {
  if (!recipeYield) return null;
  if (Array.isArray(recipeYield)) recipeYield = recipeYield[0];
  return cleanText(recipeYield) || null;
}

// ===== Heuristic HTML Parsing =====

function parseHeuristicHtml(html, sourceUrl) {
  const name = extractTitle(html);
  const ingredients = extractIngredients(html);
  const steps = extractSteps(html);

  return {
    name: name || 'Untitled Recipe',
    ingredients: ingredients.map(i => ({ rawIngredient: i })),
    preparationSteps: steps,
    note: null,
    sourceName: extractDomain(sourceUrl),
    sourceUrl,
    prepTime: null,
    cookTime: null,
    servings: null,
  };
}

function extractTitle(html) {
  // Try <h1>
  const h1 = html.match(/<h1[^>]*>([\s\S]*?)<\/h1>/i);
  if (h1) {
    const text = cleanText(stripHtml(h1[1]));
    if (text && text.length < 200) return text;
  }
  // Try <title>
  const title = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  if (title) {
    let text = cleanText(stripHtml(title[1]));
    // Remove site name suffix like " - Budget Bytes"
    text = text.replace(/\s*[-|–—]\s*[^-|–—]+$/, '').trim();
    if (text) return text;
  }
  return null;
}

function extractIngredients(html) {
  const ingredients = [];

  // Look for elements with ingredient-related class names
  const ingredientPatterns = [
    /class\s*=\s*["'][^"']*(?:recipe-ingredient|wprm-recipe-ingredient|ingredient-item)[^"']*["'][^>]*>([\s\S]*?)<\/(?:li|div|span|p)/gi,
    /class\s*=\s*["'][^"']*ingredient[^"']*["'][^>]*>([\s\S]*?)<\/(?:li|div|span|p)/gi,
  ];

  for (const pattern of ingredientPatterns) {
    let match;
    while ((match = pattern.exec(html)) !== null) {
      const text = cleanText(stripHtml(match[1]));
      if (text && text.length > 2 && text.length < 200) {
        ingredients.push(text);
      }
    }
    if (ingredients.length > 0) return ingredients;
  }

  return ingredients;
}

function extractSteps(html) {
  const steps = [];

  // Look for elements with step/instruction/direction class names
  const stepPatterns = [
    /class\s*=\s*["'][^"']*(?:recipe-step|wprm-recipe-instruction|instruction-text|direction-text)[^"']*["'][^>]*>([\s\S]*?)<\/(?:li|div|span|p)/gi,
    /class\s*=\s*["'][^"']*(?:instruction|direction|step)[^"']*["'][^>]*>([\s\S]*?)<\/(?:li|div|span|p)/gi,
  ];

  for (const pattern of stepPatterns) {
    let match;
    while ((match = pattern.exec(html)) !== null) {
      const text = cleanText(stripHtml(match[1]));
      if (text && text.length > 10) {
        steps.push(text);
      }
    }
    if (steps.length > 0) return steps;
  }

  return steps;
}

// ===== Text Parsing =====

function normalizeFromText(text) {
  const lines = text.split(/\n/).map(l => l.trim()).filter(Boolean);
  if (lines.length === 0) {
    throw new Error('Empty recipe text provided');
  }


  let name = 'Untitled Recipe';
  let ingredientLines = [];
  let stepLines = [];

  // Try to find section headers
  const ingredientHeaderIdx = lines.findIndex(l => /^(ingredients|ingredient list)\s*:?\s*$/i.test(l));
  const stepHeaderIdx = lines.findIndex(l => /^(instructions|directions|steps|method|preparation)\s*:?\s*$/i.test(l));

  if (ingredientHeaderIdx >= 0 || stepHeaderIdx >= 0) {
    // Extract name from lines before first header
    const firstHeader = Math.min(
      ingredientHeaderIdx >= 0 ? ingredientHeaderIdx : Infinity,
      stepHeaderIdx >= 0 ? stepHeaderIdx : Infinity
    );
    if (firstHeader > 0) {
      name = lines[0];
    }

    if (ingredientHeaderIdx >= 0) {
      const end = stepHeaderIdx > ingredientHeaderIdx ? stepHeaderIdx : lines.length;
      ingredientLines = lines.slice(ingredientHeaderIdx + 1, end);
    }

    if (stepHeaderIdx >= 0) {
      const end = ingredientHeaderIdx > stepHeaderIdx ? ingredientHeaderIdx : lines.length;
      stepLines = lines.slice(stepHeaderIdx + 1, end);
    }
  } else {
    // No headers found — first line is name, rest are ingredients until we see numbered steps
    name = lines[0];
    const remaining = lines.slice(1);
    const firstNumbered = remaining.findIndex(l => /^\d+[\.\)]\s/.test(l));
    if (firstNumbered >= 0) {
      ingredientLines = remaining.slice(0, firstNumbered);
      stepLines = remaining.slice(firstNumbered);
    } else {
      ingredientLines = remaining;
    }
  }

  // Clean ingredient lines (remove bullets, dashes)
  const ingredients = ingredientLines
    .map(l => l.replace(/^[-•*]\s*/, '').trim())
    .filter(l => l.length > 1)
    .map(l => ({ rawIngredient: l }));

  // Clean step lines (remove numbering)
  const preparationSteps = stepLines
    .map(l => l.replace(/^\d+[\.\)]\s*/, '').trim())
    .filter(l => l.length > 5);

  return {
    name,
    ingredients,
    preparationSteps,
    note: null,
    sourceName: null,
    sourceUrl: null,
    prepTime: null,
    cookTime: null,
    servings: null,
  };
}

// ===== Object Normalization =====

function normalizeFromObject(recipe) {
  const name = cleanText(recipe.name) || 'Untitled Recipe';

  let ingredients = [];
  if (Array.isArray(recipe.ingredients)) {
    ingredients = recipe.ingredients.map(i => {
      if (typeof i !== 'object' || i === null) return { rawIngredient: cleanText(i) };
      if (i.rawIngredient) return { rawIngredient: cleanText(i.rawIngredient) };
      return { rawIngredient: cleanText([i.quantity, i.name, i.note].filter(Boolean)) };
    }).filter(i => i.rawIngredient);
  }

  let preparationSteps = [];
  if (Array.isArray(recipe.preparationSteps || recipe.steps || recipe.instructions)) {
    preparationSteps = (recipe.preparationSteps || recipe.steps || recipe.instructions)
      .map(s => cleanText(s))
      .filter(Boolean);
  }

  return {
    name,
    ingredients,
    preparationSteps,
    note: cleanText(recipe.note || recipe.description) || null,
    sourceName: cleanText(recipe.sourceName || recipe.source) || null,
    sourceUrl: recipe.sourceUrl || recipe.url || null,
    prepTime: cleanText(recipe.prepTime || '') || null,
    cookTime: cleanText(recipe.cookTime || '') || null,
    servings: cleanText(recipe.servings || '') || null,
  };
}

// ===== Utilities =====

// A tag, comment or doctype. A "<" followed by anything else is literal text ("temp < 5").
const TAG = /<[a-z/!?][^>]*>/gi;

function stripHtml(html) {
  return html.replace(TAG, ' ').replace(/\s+/g, ' ');
}

// Named entities likely to appear in recipes. Accented letters are handled in decodeEntity.
const NAMED_ENTITIES = new Map(Object.entries({
  lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', ensp: ' ', emsp: ' ', thinsp: ' ',
  frac12: '½', frac13: '⅓', frac23: '⅔', frac14: '¼', frac34: '¾', frac15: '⅕', frac25: '⅖',
  frac35: '⅗', frac45: '⅘', frac16: '⅙', frac56: '⅚', frac18: '⅛', frac38: '⅜', frac58: '⅝', frac78: '⅞',
  frasl: '⁄', times: '×', deg: '°', ordm: 'º', plusmn: '±', micro: 'µ',
  ndash: '–', mdash: '—', lsquo: '‘', rsquo: '’', ldquo: '“', rdquo: '”', laquo: '«', raquo: '»',
  hellip: '…', bull: '•', middot: '·', copy: '©', reg: '®', trade: '™',
  aelig: 'æ', AElig: 'Æ', oelig: 'œ', OElig: 'Œ', oslash: 'ø', Oslash: 'Ø', szlig: 'ß',
}));

const COMBINING_ACCENTS = {
  grave: '\u0300', acute: '\u0301', circ: '\u0302', tilde: '\u0303', uml: '\u0308', ring: '\u030a', cedil: '\u0327',
};

// Browsers read &#128;-&#159; as Windows-1252, e.g. &#150; is an en dash
const WINDOWS_1252 = '€\x81‚ƒ„…†‡ˆ‰Š‹Œ\x8dŽ\x8f\x90‘’“”•–—˜™š›œ\x9džŸ';

function decodeEntity(entity, body) {
  if (body[0] === '#') {
    const code = /^#x/i.test(body) ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10);
    if (code < 0x20) return ' ';
    if (code >= 0x80 && code <= 0x9f) return WINDOWS_1252[code - 0x80];
    if (code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) return ''; // not a character
    return String.fromCodePoint(code);
  }
  if (NAMED_ENTITIES.has(body)) return NAMED_ENTITIES.get(body);
  const accented = body.match(/^([A-Za-z])(grave|acute|circ|tilde|uml|ring|cedil)$/);
  if (accented) {
    const letter = (accented[1] + COMBINING_ACCENTS[accented[2]]).normalize('NFC');
    if (letter.length === 1) return letter;
  }
  return entity;
}

// Pages can put any JSON value in any field: keep strings and numbers, join arrays of them, drop the rest.
function toText(value) {
  if (Array.isArray(value)) return value.filter(v => !Array.isArray(v)).map(toText).join(' ');
  return typeof value === 'string' || typeof value === 'number' ? String(value) : '';
}

function cleanText(value) {
  return toText(value)
    .replace(/&amp;/g, '&')
    .replace(/&(#\d+|#x[\da-f]+|[a-z]+\d*);/gi, decodeEntity)
    .replace(TAG, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function extractDomain(url) {
  try {
    const u = new URL(url);
    return u.hostname.replace(/^www\./, '');
  } catch {
    return null;
  }
}
