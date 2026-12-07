import { readFileSync } from "node:fs";
import { Ajv2020, type ErrorObject, type ValidateFunction } from "ajv/dist/2020.js";
import { CoreError } from "../../common/src/errors.js";
import type { ActivationRecord, TransactionJournal } from "../../spec/src/types.js";

function loadSchema(name: string): object {
  return JSON.parse(
    readFileSync(new URL(`../../spec/schemas/${name}`, import.meta.url), "utf8")
  ) as object;
}

const ajv = new Ajv2020({ allErrors: true, strict: false });
const journalValidator = ajv.compile(loadSchema("transaction-journal.schema.json"));
const activationValidator = ajv.compile(loadSchema("activation-record.schema.json"));

function schemaError(code: string, kind: string, errors: ErrorObject[] | null | undefined): CoreError {
  return new CoreError(code, `${kind} does not match its schema`, {
    errors: (errors ?? []).map((item) => ({
      path: item.instancePath || "/",
      keyword: item.keyword,
      message: item.message ?? "invalid"
    }))
  });
}

export function validateTransactionJournal(input: unknown): TransactionJournal {
  const validator = journalValidator as ValidateFunction<TransactionJournal>;
  if (!validator(input)) {
    throw schemaError("INVALID_TRANSACTION_JOURNAL", "TransactionJournal", validator.errors);
  }
  return input as TransactionJournal;
}

export function validateActivationRecord(input: unknown): ActivationRecord {
  const validator = activationValidator as ValidateFunction<ActivationRecord>;
  if (!validator(input)) {
    throw schemaError("INVALID_ACTIVATION_RECORD", "ActivationRecord", validator.errors);
  }
  return input as ActivationRecord;
}
