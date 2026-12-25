const commerce = Object.freeze({ dept: '电商部', agent: '电商主管' });
const operations = Object.freeze({ dept: '部门经营', agent: '经营主管' });

const owners = new Map([
  ['cecd1e6d-c214-46ed-895e-8a551d9ed4f8', commerce],
  ['73fa9228-48f8-4a6b-8997-42b0e7eeabd0', commerce],
  ['d7fbe362-1b47-4975-8e7c-cdd0a29f4396', commerce],
  ['7ca1170f-3a08-4207-bd97-636de9e4b36b', commerce],
  ['41f5542b-df35-4741-8646-1d0091d5e3ae', commerce],
  ['cfab0102-3a1b-4d12-ae82-4198dcb93baa', operations],
  ['aa9fa2a8-69f8-4ee6-9caa-1d6659221246', operations],
]);

export function recurringOwner(id) {
  return owners.get(id) ?? null;
}
