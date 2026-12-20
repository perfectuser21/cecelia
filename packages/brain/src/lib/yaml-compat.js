import * as yaml from 'js-yaml';

function legacySchema() {
  // 4.x 的集合是普通映射。沿用库的安全键写入和别名管理，避免 Set 序列化成空对象。
  const set = {
    ...yaml.mapTag,
    tagName: yaml.setTag.tagName,
    addPair: (target, key, value) => value === null
      ? yaml.mapTag.addPair(target, key, value)
      : 'cannot resolve a set item',
  };
  // 5.x 的显式整数规则仍支持旧版带符号的进制前缀。只有十进制单个 -0 需要归正。
  const integer = {
    ...yaml.intCoreTag,
    resolve: source => source === '-0' ? 0 : yaml.intCoreTag.resolve(source, true),
    checkPattern: source => yaml.intCoreTag.resolve(source, true) !== yaml.NOT_RESOLVED,
  };
  // 旧版仅在没有符号时允许省略小数点前的零。
  const signedFraction = /^[+-]\.\d/;
  const float = {
    ...yaml.floatCoreTag,
    resolve: source => signedFraction.test(source) ? yaml.NOT_RESOLVED : yaml.floatCoreTag.resolve(source),
    checkPattern: source => !signedFraction.test(source) && yaml.floatCoreTag.checkPattern(source),
  };
  // 保持核心模式，避免把 on、yes 解析为布尔值。
  return yaml.CORE_SCHEMA.withTags(integer, float, set, yaml.timestampTag, yaml.mergeTag, yaml.binaryTag, yaml.omapTag, yaml.pairsTag);
}

const schema = 'mergeTag' in yaml ? legacySchema() : undefined;

export function load(source) {
  if (schema) return yaml.load(source, { schema });
  return ('load' in yaml ? yaml : yaml.default).load(source);
}
