/**
 * AnyListClient against the real anylist-js submodule, with only the network
 * stubbed. The tool tests mock AnyListClient, so they can't notice when a
 * submodule bump changes the API it relies on.
 */
import { test, mock, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import AnyList from '../anylist-js/lib/index.js';
import AnyListClient from '../src/anylist-client.js';

afterEach(() => mock.restoreAll());

const LIST = 'Groceries';

function account() {
  return {
    shoppingListsResponse: {
      newLists: [{
        identifier: 'list1',
        name: LIST,
        items: [{
          identifier: 'item1',
          listId: 'list1',
          name: 'Milk',
          categoryMatchId: 'dairy',
          photoIds: ['photo1'],
          storeIds: ['store1'],
        }],
      }],
      orderedIds: ['list1'],
      listResponses: [{
        listId: 'list1',
        isFullSync: true,
        categoryGroupResponses: [{
          categoryGroup: {
            identifier: 'group1',
            listId: 'list1',
            name: 'Aisles',
            categories: [
              { identifier: 'cat1', categoryGroupId: 'group1', name: 'Dairy', systemCategory: 'dairy' },
              { identifier: 'cat2', categoryGroupId: 'group1', name: 'Aisle 5' },
            ],
          },
        }],
      }],
    },
    recipeDataResponse: {
      recipeDataId: 'recipeData1',
      recipes: [{ identifier: 'recipe1', name: 'Soup' }],
      recipeCollections: [{ identifier: 'col1', name: 'Dinners', recipeIds: ['recipe1'] }],
    },
    mealPlanningCalendarResponse: {
      calendarId: 'cal1',
      responseVersion: 1,
      isFullSync: true,
      events: [{ identifier: 'event1', date: '2026-12-27', title: 'Soup night', recipeId: 'recipe1' }],
    },
  };
}

/** Connect to a fake server. `server.data` is what the next sync returns. */
async function connect() {
  const server = { data: account(), posts: [] };
  mock.method(AnyList.prototype, 'login', async function () {
    this.uid = 'user1';
    this.client = {
      post: async (url, { body } = {}) => {
        if (url === 'data/user-data/get') {
          return { statusCode: 200, body: new this.protobuf.PBUserDataResponse(server.data).toBuffer() };
        }
        server.posts.push({ url, body: body?.getBuffer().toString('latin1') });
        return { statusCode: 200, body: Buffer.alloc(0) };
      },
    };
  });
  const client = new AnyListClient({ username: 'test@example.com', password: 'pw', defaultListName: LIST });
  await client.connect();
  return { client, server };
}

test('the account copy is never written to disk', async () => {
  const { client } = await connect();
  assert.equal(client.client.userDataFile, null);
});

test('connect() to the same list picks up changes made elsewhere', async () => {
  const { client, server } = await connect();
  server.data.shoppingListsResponse.newLists[0].items.push({ identifier: 'item2', listId: 'list1', name: 'Eggs' });

  await client.connect();
  assert.deepEqual((await client.getItems()).map(i => i.name), ['Milk', 'Eggs']);
});

test('getCategoryGroups returns the custom categories', async () => {
  const { client } = await connect();
  const [group] = await client.getCategoryGroups();
  assert.equal(group.name, 'Aisles');
  assert.deepEqual(group.categories.map(c => [c.name, c.isSystem]), [['Dairy', true], ['Aisle 5', false]]);
});

test('createCategory posts to the v2 endpoint', async () => {
  const { client, server } = await connect();
  const created = await client.createCategory('Aisle 6');
  assert.equal(created.name, 'Aisle 6');
  assert.equal(server.posts[0].url, 'data/shopping-lists/update-v2');
  assert.match(server.posts[0].body, /create-category/);
});

test('deleteCategory fails when the category survives the re-sync', async () => {
  const { client } = await connect();
  await assert.rejects(client.deleteCategory('Aisle 5'), /still present after a server refresh/);
});

test('deleteCategory succeeds when the server dropped the category', async () => {
  const { client, server } = await connect();
  server.data.shoppingListsResponse.listResponses[0].categoryGroupResponses[0].categoryGroup.categories.pop();
  await client.deleteCategory('Aisle 5');
  const [group] = await client.getCategoryGroups();
  assert.deepEqual(group.categories.map(c => c.name), ['Dairy']);
});

test('addItemToCategory sends the category assignment', async () => {
  const { client, server } = await connect();
  const item = await client.addItemToCategory('Chips', 'Aisle 5');
  assert.equal(item.categoryMatchId, 'aisle-5');
  assert.match(server.posts[0].body, /add-shopping-list-item/);
  assert.match(server.posts[0].body, /cat2/);
});

test('setItemCategory reports the fields it drops', async () => {
  const { client } = await connect();
  const result = await client.setItemCategory('Milk', 'Aisle 5');
  assert.deepEqual(result.droppedFields, ['1 photo(s)', '1 store assignment(s)']);
});

test('addItem waits for the save of an item that already exists', async () => {
  const { client, server } = await connect();
  await client.addItem('Milk', 2);
  assert.match(server.posts[0].body, /set-list-item-quantity/);
});

test('addItem reports a failed save of an item that already exists', async () => {
  const { client } = await connect();
  client.client.client.post = async () => { throw new Error('boom'); };
  await assert.rejects(client.addItem('Milk', 2), /Failed to add item "Milk": boom/);
});

test('recipe reads pick up changes made elsewhere', async () => {
  const { client, server } = await connect();
  await client.getRecipes();
  server.data.recipeDataResponse.recipes.push({ identifier: 'recipe2', name: 'Stew' });
  assert.deepEqual((await client.getRecipes()).map(r => r.name), ['Soup', 'Stew']);
  assert.equal((await client.getRecipeDetails('Stew')).identifier, 'recipe2');
});

test('meal plan reads pick up changes made elsewhere', async () => {
  const { client, server } = await connect();
  const [event] = await client.getMealPlanEvents();
  assert.equal(event.recipeName, 'Soup');
  server.data.mealPlanningCalendarResponse.events.push({ identifier: 'event2', date: '2026-12-28', title: 'Leftovers' });
  assert.deepEqual((await client.getMealPlanEvents()).map(e => e.title), ['Soup night', 'Leftovers']);
});

test('recipe collections can be listed, created and deleted', async () => {
  const { client, server } = await connect();
  assert.deepEqual(await client.getRecipeCollections(), [
    { identifier: 'col1', name: 'Dinners', recipeCount: 1, recipeNames: ['Soup'] },
  ]);

  const created = await client.createRecipeCollection('Lunches', ['soup']);
  assert.equal(created.name, 'Lunches');
  assert.match(server.posts.at(-1).body, /new-recipe-collection/);

  await client.deleteRecipeCollection('dinners');
  assert.match(server.posts.at(-1).body, /remove-recipe-collection/);
  assert.match(server.posts.at(-1).body, /col1/);
});
