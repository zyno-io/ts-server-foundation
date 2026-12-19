package main

import (
	"fmt"
	"path/filepath"
	"strings"
	"testing"
)

func assertIndexedAccessUnknown(t *testing.T, reg *registry, class, property, access string) {
	t.Helper()
	want := "{kind: 2, typeName: " + quote(access) + "}"
	if got := classProperty(t, reg, class, property); got != want {
		t.Errorf("%s.%s = %s, want %s", class, property, got, want)
	}
}

func TestIndexedAccessRejectsLossyShapes(t *testing.T) {
	files := indexedAccessFixtureFiles()
	files["node_modules/@scope/direct/index.d.ts"] = `
interface Numeric { [key: number]: string }
declare class Serialized { field: string; toJSON(): 'wire'; }
export declare class Pkg {
    args: [string, ...number[]];
    optionalTuple: [label: string, flag?: boolean];
    fixedTuple: readonly [label: string, flag: boolean];
    numberIndex: Numeric;
    numericRecord: Record<number, { id: number }>;
    symbolIndex: { [key: symbol]: boolean };
    nested: { ok: string; payload: Numeric };
    value: Serialized;
}
`
	files["consumer.ts"] = `
import { http } from '@zyno-io/ts-server-foundation';
import type { Pkg } from '@scope/direct';
export class Holder {
    rest: Pkg['args'];
    optionalTuple: Pkg['optionalTuple'];
    fixedTuple: Pkg['fixedTuple'];
    numberIndex: Pkg['numberIndex'];
    numericRecord: Pkg['numericRecord'];
    symbolIndex: Pkg['symbolIndex'];
    nested: Pkg['nested'];
    directIndex: Pkg['numberIndex'][42];
    value: Pkg['value'];
}
/** Projection */
interface IProjection { item: Pkg['value']; }
export class Controller {
    @http.GET()
    list(): Promise<IProjection[]> { return null as never; }
}
`
	reg := loadIndexedAccessFixture(t, files)
	for name, access := range map[string]string{
		"rest": "Pkg['args']", "optionalTuple": "Pkg['optionalTuple']", "numberIndex": "Pkg['numberIndex']",
		"numericRecord": "Pkg['numericRecord']", "symbolIndex": "Pkg['symbolIndex']", "nested": "Pkg['nested']", "value": "Pkg['value']",
	} {
		assertIndexedAccessUnknown(t, reg, "Holder", name, access)
	}
	assertIndexedAccessUnknown(t, reg, "Holder", "fixedTuple", "Pkg['fixedTuple']")
	if got := classProperty(t, reg, "Holder", "directIndex"); withoutIndexedProvenance(got) != inlineIndexed("{kind: 6}") {
		t.Errorf("numeric index lookup = %s, want string", got)
	}
	route := indexedAccessRoute(t, reg, "Controller", "list")
	assertContainsAll(t, route, `name: "item", type: {kind: 2, typeName: "Pkg['value']"}`)
	assertNotContains(t, route, `name: "field"`)
}

func TestIndexedAccessPreservesMarkerAliases(t *testing.T) {
	files := indexedAccessFixtureFiles()
	files["node_modules/@zyno-io/ts-server-foundation/index.d.ts"] = indexedAccessFoundationTypes + `
export type ApiName<T extends string> = TypeAnnotation<'openapi:name', T>;
export type ApiType<Name extends string, T> = T & ApiName<Name>;
export type OnUpdate<T extends string> = TypeAnnotation<'tsf:onUpdate', T>;
export type MySQL<Options extends object = {}> = TypeAnnotation<'database:mysql', Options>;
export type Unhandled<T> = TypeAnnotation<'test:unhandled', T>;
`
	files["node_modules/@scope/direct/index.d.ts"] = `
import type {ApiType, OnUpdate as Update, MySQL, Unhandled} from '@zyno-io/ts-server-foundation';
type OnUpdate<T> = { actual: T };
type Tag<K extends string, V> = { readonly 'typia.tag'?: { readonly kind: K; readonly value: V; target: 'string' } };
interface Fields<T extends string> {
    onUpdate: Date & Update<T>;
    textUpdate: string & Update<T>;
}
export interface MarkerCases extends Fields<'CURRENT_TIMESTAMP'> {
    api: ApiType<'PublishedName', { field: string }>;
    textApi: ApiType<'PublishedText', string>;
    mySql: string & MySQL<{ type: 'varchar' }>;
    custom: OnUpdate<'local'>;
    unsafe: string & Unhandled<{ callback(): string }>;
    optionTag: string & Tag<'openapi:example', { id: 'sample' }>;
}
`
	files["consumer.ts"] = `
import type {MarkerCases} from '@scope/direct';
export class Holder {
    api: MarkerCases['api'];
    onUpdate: MarkerCases['onUpdate'];
    textUpdate: MarkerCases['textUpdate'];
    textApi: MarkerCases['textApi'];
    mySql: MarkerCases['mySql'];
    custom: MarkerCases['custom'];
    unsafe: MarkerCases['unsafe'];
    optionTag: MarkerCases['optionTag'];
}
`
	reg := loadIndexedAccessFixture(t, files)
	for _, name := range []string{"api", "onUpdate", "custom", "unsafe", "optionTag"} {
		assertIndexedAccessUnknown(t, reg, "Holder", name, "MarkerCases['"+name+"']")
	}
	assertContainsAll(t, classProperty(t, reg, "Holder", "textApi"), `{kind: 6}`, `"openapi:name": {kind: 10, literal: "PublishedText"}`)
	assertContainsAll(t, classProperty(t, reg, "Holder", "textUpdate"), `{kind: 6}`, `"tsf:onUpdate": {kind: 10, literal: "CURRENT_TIMESTAMP"}`)
	assertContainsAll(t, classProperty(t, reg, "Holder", "mySql"), `{kind: 6}`, `database: {mysql: {"type": "varchar"}}`)
}

func TestIndexedAccessNestedSourceNodes(t *testing.T) {
	files := indexedAccessFixtureFiles()
	files["node_modules/@scope/direct/index.d.ts"] = `export interface Pkg { carrier: 'twilio' | 'telnyx'; name: string; count: number }`
	files["consumer.ts"] = `
import type {Pkg} from '@scope/direct';
class Local { prop: Pkg['carrier']; }
type Pair<A, B> = [A, B];
export class Holder {
    nested: Local['prop'];
    pair: Pair<Pkg['name'], Pkg['count']>;
    duplicate: Pair<Pkg['name'], Pkg['name']>;
    mixed: Pair<'local', Pkg['count']>;
}
`
	reg := loadIndexedAccessFixture(t, files)
	for name, want := range map[string]string{
		"nested":    inlineIndexed(indexedCarrier),
		"pair":      `{kind: 15, types: [{type: {kind: 6, openApiInline: true}}, {type: {kind: 7, openApiInline: true}}], typeName: "Pair"}`,
		"duplicate": `{kind: 15, types: [{type: {kind: 6, openApiInline: true}}, {type: {kind: 6, openApiInline: true}}], typeName: "Pair"}`,
		"mixed":     `{kind: 15, types: [{type: {kind: 10, literal: "local"}}, {type: {kind: 7, openApiInline: true}}], typeName: "Pair"}`,
	} {
		if got := classProperty(t, reg, "Holder", name); withoutIndexedProvenance(got) != want {
			t.Errorf("Holder.%s = %s, want %s", name, got, want)
		}
	}
}

func TestIndexedAccessDateUsesOnlyVisibleBindings(t *testing.T) {
	files := indexedAccessFixtureFiles()
	files["node_modules/@scope/direct/index.d.ts"] = `
export declare class Pkg { when: Date; dated: { date: Date; label: string }; }
`
	files["consumer.ts"] = `
import type {Pkg} from '@scope/direct';
function unused(globalThis: unknown) { return globalThis; }
export class Holder { when: Pkg['when']; }
export function scoped(globalThis: { Date: unknown }) {
    class Inner { when: Pkg['when']; dated: Pkg['dated']; }
    return Inner;
}
`
	root := writeIndexedAccessFixture(t, files)
	output, _ := compileFixture(t, root, filepath.Join(root, "out"))
	js := output["consumer.js"]
	if count := strings.Count(js, "() => globalThis.Date"); count != 1 {
		t.Errorf("emitted %d Date thunks, want one for the unshadowed Holder", count)
	}
	head, tail, ok := strings.Cut(js, "function scoped(globalThis)")
	if !ok || !strings.Contains(head, "() => globalThis.Date") || strings.Contains(tail, "() => globalThis.Date") {
		t.Fatalf("Date thunk is in the wrong scope:\n%s", js)
	}
	assertNotContains(t, tail, `\"name\":\"label\"`)
	assertNotContains(t, js, indexedDateGuardName)
}

func TestIndexedAccessOptionalBooleanAndEnums(t *testing.T) {
	files := indexedAccessFixtureFiles()
	files["node_modules/@scope/direct/index.d.ts"] = `
export enum Tier { A = 'silver', B = 'gold' }
export enum Single { A = 1 }
export declare class Pkg { flag?: boolean; tier?: Tier; single?: Single; onlyTrue?: true; }
`
	files["consumer.ts"] = `
import type {Pkg} from '@scope/direct';
export class Holder { flag: Pkg['flag']; tier: Pkg['tier']; single: Pkg['single']; onlyTrue: Pkg['onlyTrue']; }
`
	reg := loadIndexedAccessFixture(t, files)
	for name, want := range map[string]string{
		"flag":   `{kind: 12, types: [{kind: 8}, {kind: 4}]}`,
		"tier":   `{kind: 12, types: [{kind: 11, typeName: "Tier", values: ["silver", "gold"]}, {kind: 4}]}`,
		"single": `{kind: 12, types: [{kind: 11, typeName: "Single", values: [1]}, {kind: 4}]}`,
	} {
		if got := classProperty(t, reg, "Holder", name); withoutIndexedProvenance(got) != inlineIndexed(want) {
			t.Errorf("Holder.%s = %s, want %s", name, got, want)
		}
	}
	assertIndexedAccessUnknown(t, reg, "Holder", "onlyTrue", "Pkg['onlyTrue']")
}

func TestIndexedAccessLongAliasChainKeepsLegacyConstructor(t *testing.T) {
	files := indexedAccessFixtureFiles()
	var ts strings.Builder
	ts.WriteString("class Dean { id: number }; type L0 = { value: Dean };\n")
	for i := 1; i <= 84; i++ {
		fmt.Fprintf(&ts, "type L%d = L%d;\n", i, i-1)
	}
	ts.WriteString("export class Holder { v: L84['value']; }")
	files["consumer.ts"] = ts.String()
	reg := loadIndexedAccessFixture(t, files)
	want := `{kind: 16, typeName: "Dean", classType: () => (typeof Dean !== "undefined" ? Dean : (typeof exports !== "undefined" ? exports.Dean : undefined))}`
	if got := classProperty(t, reg, "Holder", "v"); got != want {
		t.Errorf("deep alias metadata = %s, want the legacy constructor", got)
	}
}

func TestIndexedAccessRenderBudgetIsAtomic(t *testing.T) {
	files := indexedAccessFixtureFiles()
	// Both the old structural probe and a domain of allowed literals larger
	// than the render budget must remain entirely unknown.
	var ts strings.Builder
	ts.WriteString("type L0 = { leaf: number };\n")
	for i := 1; i <= 15; i++ {
		fmt.Fprintf(&ts, "type L%d = { left: L%d; right: L%d };\n", i, i-1, i-1)
	}
	ts.WriteString("export interface Box { value: L15; small: L3; many: 'start'")
	for i := range maxIndexedRenderNodes {
		fmt.Fprintf(&ts, " | 'literal%d'", i)
	}
	ts.WriteString("; }")
	files["node_modules/@scope/direct/index.d.ts"] = ts.String()
	files["consumer.ts"] = `
import type {Box} from '@scope/direct';
export class Holder { tree: Box['value']; repeat: Box['value']; small: Box['small']; smallAgain: Box['small']; many: Box['many']; manyAgain: Box['many']; }
`
	reg := loadIndexedAccessFixture(t, files)
	for name, access := range map[string]string{
		"tree": "value", "repeat": "value", "small": "small", "smallAgain": "small", "many": "many", "manyAgain": "many",
	} {
		assertIndexedAccessUnknown(t, reg, "Holder", name, "Box['"+access+"']")
	}
}

func TestIndexedAccessOnExportedInterfaceAfterLongComment(t *testing.T) {
	files := indexedAccessFixtureFiles()
	files["node_modules/@scope/direct/index.d.ts"] = `
export declare class Account { carrier: 'twilio' | 'telnyx'; scheduledAt: Date | null; }
`
	files["service.ts"] = `
import type { Account } from '@scope/direct';
/** A long leading comment leaves the historical text declaration selected instead of the AST declaration. */
export interface AccountResponse {
    carrier: Account['carrier'];
    scheduledAt?: Account['scheduledAt'];
}
export interface AccountDetailResponse extends AccountResponse {
    detail: boolean;
}
`
	files["consumer.ts"] = `
import type { AccountDetailResponse } from './service';
export class Consumer { response!: AccountDetailResponse; }
`
	reg := loadIndexedAccessFixture(t, files)
	for _, info := range reg.orderedFiles() {
		if filepath.Base(string(info.file.FileName())) == "service.ts" {
			decl, ok := chooseInterface(info, "AccountResponse", 0)
			if !ok || decl.source != "text" {
				t.Fatal("fixture must use legacy text declarations")
			}
			expr := aliasMetadataExpression(info, reg)
			assertContainsAll(t, expr, `openApiLegacyTypeName: "Account['carrier']"`, `openApiLegacyTypeName: "Account['scheduledAt']"`)
			if strings.Count(expr, `openApiLegacyTypeName: "Account['carrier']"`) != 2 {
				t.Fatalf("expected carrier in the original and inherited exported DTO: %s", expr)
			}
		}
	}
	expr := classProperty(t, reg, "Consumer", "response")
	assertContainsAll(t, expr, `openApiLegacyTypeName: "Account['carrier']"`, `openApiLegacyTypeName: "Account['scheduledAt']"`)
}

func TestIndexedAccessPreservesLegacyMixedSourceUnionConversion(t *testing.T) {
	files := indexedAccessFixtureFiles()
	files["node_modules/@scope/direct/index.d.ts"] = `
export enum Tier { One = 1, Two = 2 }
export declare class Account { when: Date; tier: Tier; }
`
	files["consumer.ts"] = `
import type { Account } from '@scope/direct';
export type Scheduled = Account['when'];
/** This long leading comment keeps the text declaration selected while its property docs can be recovered. */
interface DocumentedSchedule {
    /** When the account is scheduled. */
    when: Account['when'];
}
export class Consumer {
    documented!: DocumentedSchedule;
    mixed!: DocumentedSchedule | string;
    scheduled!: Account['when'] | string;
    tier!: Account['tier'] | '1';
    alias!: Scheduled | string;
    nested!: ({ when: Account['when'] } | { note: string })[];
    nullable!: Account['when'] | null;
}
`
	reg := loadIndexedAccessFixture(t, files)
	for name, want := range map[string]string{
		"scheduled": `{kind: 12, types: [{kind: 2, typeName: "Account['when']"}, {kind: 6}]}`,
		"tier":      `{kind: 12, types: [{kind: 2, typeName: "Account['tier']"}, {kind: 10, literal: "1"}]}`,
		"alias":     `{kind: 12, types: [{kind: 6, typeName: "Scheduled"}, {kind: 6}]}`,
	} {
		if got := classProperty(t, reg, "Consumer", name); got != want {
			t.Errorf("%s = %s, want %s", name, got, want)
		}
	}
	nested := classProperty(t, reg, "Consumer", "nested")
	assertContainsAll(t, nested, `name: "when", type: {kind: 2, typeName: "Account['when']"}`)
	assertNotContains(t, nested, "openApiInline")
	documented := reg.interfaceDocs.render(classProperty(t, reg, "Consumer", "documented"), nil)
	assertContainsAll(t, documented, "openApiInline: true", `description: "When the account is scheduled."`)
	mixed := reg.interfaceDocs.render(classProperty(t, reg, "Consumer", "mixed"), nil)
	assertContainsAll(t, mixed, `name: "when", type: {kind: 2, typeName: "Account['when']"}`, `description: "When the account is scheduled."`)
	assertNotContains(t, mixed, "openApiInline")
	assertContainsAll(t, classProperty(t, reg, "Consumer", "nullable"), "openApiInline: true", strings.TrimSuffix(indexedDateExpr, "}"))
}
