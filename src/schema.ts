
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const TYPES = ['object', 'array', 'string', 'number', 'integer', 'boolean', 'null'] as const;

export type JsonSchemaType = (typeof TYPES)[number];

export interface JsonSchema {
  readonly $schema?: string; readonly title?: string; readonly description?: string;
  readonly type?: JsonSchemaType | readonly JsonSchemaType[];
  readonly properties?: Readonly<Record<string, JsonSchema>>; readonly required?: readonly string[];
  readonly additionalProperties?: boolean | JsonSchema; readonly items?: JsonSchema;
  readonly enum?: readonly unknown[];
}

const KEYWORDS = [
  '$schema', 'title', 'description', 'type', 'properties', 'required', 'additionalProperties', 'items', 'enum',
] as const satisfies readonly (keyof JsonSchema)[];

export class SchemaError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SchemaError';
  }
}

const TYPE_LISTS: Readonly<Record<JsonSchemaType, readonly JsonSchemaType[]>> = {
  object: ['object'],
  array: ['array'],
  string: ['string'],
  number: ['number'],
  integer: ['integer'],
  boolean: ['boolean'],
  null: ['null'],
};

function typesOf(schema: JsonSchema): readonly JsonSchemaType[] {
  const type = schema.type;
  if (type === undefined) return [];
  return typeof type === 'string' ? (TYPE_LISTS[type] ?? [type]) : type;
}

function checkSchema(schema: unknown, at: string): asserts schema is JsonSchema {
  const where = at === '' ? 'the schema' : at;
  if (!isRecord(schema)) {
    throw new SchemaError(`${where} is not a JSON object`);
  }
  for (const key of Object.keys(schema)) {
    if (!(KEYWORDS as readonly string[]).includes(key)) {
      throw new SchemaError(`${where} uses "${key}", which this server does not validate`);
    }
  }
  for (const word of ['$schema', 'title', 'description']) {
    if (schema[word] !== undefined && typeof schema[word] !== 'string') {
      throw new SchemaError(`${where} has a "${word}" that is not a string`);
    }
  }
  const type = schema['type'];
  const listed = type === undefined ? [] : Array.isArray(type) ? type : [type];
  if (type !== undefined) {
    if (listed.length === 0) {
      throw new SchemaError(`${where} has an empty "type"`);
    }
    for (const one of listed) {
      if (!(TYPES as readonly string[]).includes(one)) {
        throw new SchemaError(`${where} has a "type" that is not a JSON Schema type: ${JSON.stringify(one)}`);
      }
    }
  }
  const properties = schema['properties'];
  const required = schema['required'];
  const additional = schema['additionalProperties'];
  const items = schema['items'];
  const names = schema['enum'];
  const types = typesOf(schema as JsonSchema);
  if ( (properties !== undefined || required !== undefined || additional !== undefined) && !types.includes('object') ) {
    throw new SchemaError(`${where} has object keywords but no "type": "object"`);
  }
  if (items !== undefined && !types.includes('array')) {
    throw new SchemaError(`${where} has "items" but no "type": "array"`);
  }
  if (properties !== undefined) {
    if (!isRecord(properties)) {
      throw new SchemaError(`${where} has a "properties" that is not an object`);
    }
    for (const [name, sub] of Object.entries(properties)) {
      checkSchema(sub, join(at, name));
    }
  }
  if (required !== undefined && (!Array.isArray(required) || required.some((name) => typeof name !== 'string'))) {
    throw new SchemaError(`${where} has a "required" that is not an array of names`);
  }
  if (additional !== undefined && typeof additional !== 'boolean') {
    checkSchema(additional, `${where}.additionalProperties`);
  }
  if (items !== undefined) {
    checkSchema(items, `${where}.items`);
  }
  if (names !== undefined && (!Array.isArray(names) || names.length === 0)) {
    throw new SchemaError(`${where} has an "enum" that is not a non-empty array`);
  }
}

export function checkInputSchema(schema: unknown): asserts schema is JsonSchema {
  checkSchema(schema, '');
  if (!typesOf(schema).includes('object')) throw new SchemaError('an inputSchema root must be "type": "object"');
}

const TYPE_CHECKS: Record<JsonSchemaType, (value: unknown) => boolean> = {
  object: isRecord, array: Array.isArray,
  string: (value) => typeof value === 'string', number: (value) => typeof value === 'number',
  integer: (value) => typeof value === 'number' && Number.isInteger(value),
  boolean: (value) => typeof value === 'boolean', null: (value) => value === null, };

const TYPE_NAMES: Record<string, string> = {
  object: 'an object', string: 'a string', boolean: 'a boolean', };

function describe(value: unknown): string {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'an array';
  if (typeof value === 'number') return Number.isInteger(value) ? 'an integer' : 'a number';
  return TYPE_NAMES[typeof value] ?? typeof value;
}

function sameValue(left: unknown, right: unknown): boolean {
  if (left === right) return true;
  if (Array.isArray(left) && Array.isArray(right)) {
    return left.length === right.length && left.every((item, index) => sameValue(item, right[index]));
  }
  if (isRecord(left) && isRecord(right)) {
    const names = Object.keys(left);
    return (names.length === Object.keys(right).length &&
      names.every((name) => Object.hasOwn(right, name) && sameValue(left[name], right[name])) );
  }
  return false;
}

function join(at: string, name: string): string {
  return at === '' ? name : `${at}.${name}`;
}

export function validate(value: unknown, schema: JsonSchema, at = ''): string[] {
  const problems: string[] = [];
  validateInto(value, schema, at, problems);
  return problems;
}

function validateInto(value: unknown, schema: JsonSchema, at: string, problems: string[]): void {
  const where = at === '' ? 'arguments' : at;
  if (schema.enum !== undefined && !schema.enum.some((member) => sameValue(member, value))) {
    problems.push(`${where}: ${JSON.stringify(value)} is not one of ${JSON.stringify(schema.enum)}`);
    return;
  }
  const types = typesOf(schema);
  if (types.length > 0 && !types.some((type) => TYPE_CHECKS[type]?.(value) ?? false)) {
    problems.push(`${where}: expected ${types.join(' or ')}, got ${describe(value)}`);
    return;
  }
  if (isRecord(value) && types.includes('object')) {
    const properties = schema.properties ?? {};
    for (const name of schema.required ?? []) {
      if (!Object.hasOwn(value, name)) {
        problems.push(`${join(at, name)}: required property is missing`);
      }
    }

    for (const [name, item] of Object.entries(value)) {
      const sub = Object.hasOwn(properties, name) ? properties[name] : undefined;
      if (sub !== undefined) {
        validateInto(item, sub, join(at, name), problems);
        continue;
      }
      const additional = schema.additionalProperties;
      if (additional === false) {
        problems.push(`${join(at, name)}: unknown property`);
      } else if (isRecord(additional)) {
        validateInto(item, additional, join(at, name), problems);
      }
    }
  }
  if (Array.isArray(value) && types.includes('array') && schema.items !== undefined) {
    const items = schema.items;
    // The common shape, an array of plain strings, is checked inline: the generic walk
    // builds a type list, a path string and a recursion per item, which is the whole cost
    // of validating a `paths` argument at the grant bound. The answers are the generic
    // walk's, problem for problem, because a string schema with no other keyword admits
    // exactly the strings.
    if (
      isRecord(items) &&
      items['type'] === 'string' &&
      items['enum'] === undefined &&
      items['properties'] === undefined &&
      items['required'] === undefined &&
      items['additionalProperties'] === undefined &&
      items['items'] === undefined
    ) {
      for (let index = 0; index < value.length; index += 1) {
        const item: unknown = value[index];
        if (typeof item !== 'string') {
          problems.push(`${join(at, String(index))}: expected string, got ${describe(item)}`);
        }
      }
    } else {
      value.forEach((item, index) => {
        validateInto(item, items, join(at, String(index)), problems);
      });
    }
  }
}
