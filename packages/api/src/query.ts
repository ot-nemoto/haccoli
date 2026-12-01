import { invalidRequest } from "./errors.js";

/** 一覧の件数の指定（?limit=）。数字 3 桁まで。範囲は core の一覧が確かめる */
export function limitOf(raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined;
  if (!/^\d{1,3}$/.test(raw)) throw invalidRequest();
  return Number(raw);
}
