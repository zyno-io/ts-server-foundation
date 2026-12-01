package main

import (
	"path/filepath"
	"strings"
	"testing"
)

const indexedAccessFoundationTypes = `
export declare const http: { GET(): MethodDecorator };
declare const TypeAnnotationSymbol: unique symbol;
export type TypeAnnotation<Name extends string, Value = undefined> = {
    readonly [TypeAnnotationSymbol]?: unknown;
};
export type HasDefault = TypeAnnotation<'tsf:hasDefault'>;
export type Validate<F> = TypeAnnotation<'validation:custom', F>;
type TypiaTagBase<Tag> = { readonly 'typia.tag'?: Tag };
export type MaxLength<T extends number> = TypiaTagBase<{
    target: 'string';
    kind: 'maxLength';
    value: T;
    exclusive: true;
    schema: { maxLength: T };
}>;
`

func indexedAccessEdgeFiles() map[string]string {
	f := indexedAccessFixtureFiles()
	f["node_modules/@scope/direct/index.d.ts"] = `
import type { HasDefault, MaxLength, Validate } from '@zyno-io/ts-server-foundation';
import type * as Rules from './rules';
type Maybe = 'z' | 'a' | null | undefined;
interface Link { value: string; next?: Link; }
interface LinkIx { next?: DirectAccount['recursive']; }
export declare enum Tier { A = 'package', B = 'other' }
export declare enum NumericTier { A = 1 }
export declare enum StringTier { A = '1' }
export declare class Owner { externalId: string }
export declare class Parent { readonly inheritedArray: readonly ('z' | 'a')[]; inheritedOptional?: string; inheritedDate: Date; inheritedTag: ('z' | 'a') & HasDefault; inheritedUnion: 'z' | 'a'; inheritedBrand: string & MaxLength<16>; }
export declare class GenericBase<T> { inheritedGeneric: T; }
export declare class DirectAccount extends Parent {
  carrier: 'twilio' | 'telnyx'; Key: number; proper: string; optional?: string;
  readonlyArray: readonly ('z' | 'a')[]; genericMember: Box<string>; aliasNullable: Maybe;
  pkgOwner: Owner; recursive: Link; recursiveIx: LinkIx; tier: Tier;
  numericTier: NumericTier; stringTier: StringTier; member: Tier.B;
  tagged: string & Validate<typeof Rules.check>;
  brand: string & MaxLength<16>;
  wrapped: ('z' | null); nullOnly: null;
  tuple: readonly ['z', 'a'];
  partial: { good: string; derived: DirectAccount['carrier']; };
}
export declare class Box<T = number> extends GenericBase<T> { x: T; fixed: string; }
export interface Dict { [s: string]: number }
export type Mapped = { [K in 'x' | 'y']: K };
type Cond<T> = T extends number ? { x: T } : {x: string};
export type Conditional = Cond<42>;
`
	f["node_modules/@scope/direct/rules.d.ts"] = `export declare function check(value: unknown): boolean;`
	f["consumer.ts"] = `
import { http } from '@zyno-io/ts-server-foundation';
import { DirectAccount, Box, Dict, Mapped, Conditional } from '@scope/direct';
import * as Pkg from '@scope/direct';
type Key = 'proper';
type Alias = DirectAccount['aliasNullable'];
type ChainedAlias = (Alias);
export class Holder {
    key: DirectAccount[Key];
    shadow: DirectAccount['pkgOwner'];
    opt: DirectAccount['optional'];
    inheritedOpt: DirectAccount['inheritedOptional'];
    undef: NonNullable<DirectAccount['aliasNullable']>;
    aliasUndef: NonNullable<Alias>;
    chainedUndef: NonNullable<ChainedAlias>;
    generic: Box<string>['x'];
    fixed: Box<string>['fixed'];
    inheritedGeneric: Box['inheritedGeneric'];
    genericDefault: Box['x'];
    ro: DirectAccount['readonlyArray'][number];
    roInherited: DirectAccount['inheritedArray'][number];
    tup: DirectAccount['tuple'][number];
    tupIndex: DirectAccount['tuple'][0];
    dict: Dict['anything'];
    mapped: Mapped['x'];
    cond: Conditional['x'];
    anonymous: ({ x: string })['x'];
    utility: Readonly<DirectAccount>['carrier'];
    namespace: Pkg.DirectAccount['carrier'];
    unionKey: DirectAccount['proper' | 'Key'];
    recur: DirectAccount['recursive'];
    recurIx: DirectAccount['recursiveIx'];
    marker: DirectAccount['tagged'];
    pkgTier: DirectAccount['tier'];
    numericTier: DirectAccount['numericTier'];
    stringTier: DirectAccount['stringTier'];
    enumMember: DirectAccount['member'];
    localTier: Tier;
    pathDate: DirectAccount['inheritedDate'];
    pathTag: DirectAccount['inheritedTag'];
    brand: DirectAccount['brand'];
    inheritedBrand: DirectAccount['inheritedBrand'];
    wrapped: NonNullable<(DirectAccount['wrapped'])>;
    nullOnly: NonNullable<DirectAccount['nullOnly']>;
    partial: DirectAccount['partial'];
    pathUnion: DirectAccount['inheritedUnion'];
}
export class Shadow<DirectAccount extends {carrier: 'different'}> {
  v: DirectAccount['carrier'];
}
export class Unresolved<K extends keyof DirectAccount> {
  v: DirectAccount[K];
}
export class UnresolvedValue<T extends { value?: string }> {
  v: NonNullable<T['value']>;
}
export class Owner { localId: number }
export enum Tier { Local = 'local' }
interface IDate { a: 'x'; dt: DirectAccount['inheritedDate']; }
interface IOpt { a: 'x'; opt: DirectAccount['optional']; }
interface ICarrier { a: 'x'; carrier: DirectAccount['inheritedUnion']; }
declare function described<T>(v: unknown, type?: ReceiveType<T>): T;
type ReceiveType<T> = { readonly __type?: T }
export const got = described<{dt: DirectAccount['inheritedDate']}>(null);
export const got2 = described<DirectAccount['carrier']>(null);
function receive<T>(meta?: ReceiveType<T>): unknown { return meta; }
function receiveField<T extends DirectAccount>(meta?: ReceiveType<T['carrier']>): unknown { return meta; }
export const generic = receive<Box<string>['x']>();
export const nested = receive<{ x?: DirectAccount['optional'] }>();
export const expanded = receiveField<DirectAccount>();
export class Controller {
  @http.GET()
  date(): IDate { return null as never }
  @http.GET()
  opt(): IOpt { return null as never }
  @http.GET()
  carrier(): ICarrier { return null as never }
  @http.GET()
  anonymous(): {dt: DirectAccount['inheritedDate']} { return null as never }
  @http.GET()
  plain(): DirectAccount['inheritedDate'] { return null as never }
  @http.GET()
  promise(): Promise<DirectAccount['inheritedDate']> { return null as never }
  @http.GET()
  optional(): { x?: DirectAccount['optional'] } { return {}; }
  @http.GET()
  inline(): {opt: DirectAccount['optional']} { return null as never }
}
`
	f["node_modules/@zyno-io/ts-server-foundation/index.d.ts"] = indexedAccessFoundationTypes
	return f
}
func TestIndexedAccessCheckerSemantics(t *testing.T) {
	reg := loadIndexedAccessFixture(t, indexedAccessEdgeFiles())
	const (
		unsorted = `{kind: 12, types: [{kind: 10, literal: "z"}, {kind: 10, literal: "a"}]}`
		optional = `{kind: 12, types: [{kind: 6}, {kind: 4}]}`
		brand    = `{kind: 13, types: [{kind: 6}, {kind: 2, typeName: "MaxLength", validation: [{name: "maxLength", args: [{kind: 10, literal: 16}]}]}]}`
	)
	for prop, want := range map[string]string{
		"key":              `{kind: 6}`,
		"shadow":           `{kind: 18, typeName: "Owner", types: [{kind: 20, name: "externalId", type: {kind: 6}, optional: false}]}`,
		"opt":              optional,
		"inheritedOpt":     optional,
		"undef":            unsorted,
		"aliasUndef":       unsorted,
		"chainedUndef":     unsorted,
		"generic":          `{kind: 6}`,
		"genericDefault":   `{kind: 7}`,
		"fixed":            `{kind: 6}`,
		"inheritedGeneric": `{kind: 7}`,
		"ro":               unsorted,
		"roInherited":      unsorted,
		"tup":              unsorted,
		"tupIndex":         `{kind: 10, literal: "z"}`,
		"dict":             `{kind: 7}`,
		"mapped":           `{kind: 10, literal: "x"}`,
		"cond":             `{kind: 10, literal: 42}`,
		"anonymous":        `{kind: 6}`,
		"utility":          indexedCarrier,
		"namespace":        indexedCarrier,
		"unionKey":         `{kind: 12, types: [{kind: 6}, {kind: 7}]}`,
		"pkgTier":          `{kind: 11, typeName: "Tier", values: ["package", "other"]}`,
		"numericTier":      `{kind: 11, typeName: "NumericTier", values: [1]}`,
		"stringTier":       `{kind: 11, typeName: "StringTier", values: ["1"]}`,
		"enumMember":       `{kind: 10, literal: "other"}`,
		"localTier":        `{kind: 11, typeName: "Tier", values: ["local"]}`,
		"pathDate":         indexedDatePlaceholderName + "()",
		"pathUnion":        unsorted,
		"brand":            brand,
		"inheritedBrand":   brand,
		"wrapped":          `{kind: 10, literal: "z"}`,
		"nullOnly":         `{kind: 0}`,
		"partial":          `{kind: 18, types: [{kind: 20, name: "good", type: {kind: 6}, optional: false}, {kind: 20, name: "derived", type: ` + indexedCarrier + `, optional: false}]}`,
	} {
		if got := classProperty(t, reg, "Holder", prop); got != want {
			t.Errorf("Holder.%s = %s, want %s", prop, got, want)
		}
	}
	if got := classProperty(t, reg, "Shadow", "v"); got != `{kind: 10, literal: "different"}` {
		t.Errorf("Shadow.v = %s, want the type of the lexical constraint", got)
	}
	if got := classProperty(t, reg, "Unresolved", "v"); got != `{kind: 2, typeName: "DirectAccount[K]"}` {
		t.Errorf("Unresolved.v = %s, want unknown", got)
	}
	if got := classProperty(t, reg, "UnresolvedValue", "v"); got != `{kind: 2, typeName: "T['value']"}` {
		t.Errorf("UnresolvedValue.v = %s, want unknown", got)
	}
	marker := classProperty(t, reg, "Holder", "pathTag")
	assertContainsAll(t, marker, `literal: "z"`, `literal: "a"`, `"tsf:hasDefault": {kind: 4}`)
	assertNotContains(t, marker, "__tsf_runtime_")
	custom := classProperty(t, reg, "Holder", "marker")
	assertContainsAll(t, custom, "{kind: 6}")
	for _, ref := range []string{"Rules", "classType", "__tsf_runtime_"} {
		assertNotContains(t, custom, ref)
	}
	for _, prop := range []string{"recur", "recurIx"} {
		got := classProperty(t, reg, "Holder", prop)
		if len(got) > 1000 || !strings.Contains(got, `name: "next"`) {
			t.Errorf("Holder.%s did not render a bounded recursive type: %s", prop, got)
		}
	}
}

func TestIndexedAccessTypiaAndTextOnlyCallsAreUnchanged(t *testing.T) {
	reg := loadIndexedAccessFixture(t, indexedAccessEdgeFiles())
	const optional = `{kind: 18, types: [{kind: 20, name: "x", type: {kind: 12, types: [{kind: 6}, {kind: 4}]}, optional: true}]}`
	if got := indexedAccessRoute(t, reg, "Controller", "optional"); got != optional {
		t.Errorf("inline Typia route = %s, want %s", got, optional)
	}
	want := map[string]string{
		"Box<string>['x']":                  "{kind: 6}",
		"DirectAccount['carrier']":          `{kind: 12, types: [{kind: 10, literal: "telnyx"}, {kind: 10, literal: "twilio"}]}`,
		"{ x?: DirectAccount['optional'] }": optional,
	}
	var expanded bool
	for _, info := range reg.orderedFiles() {
		for _, call := range info.calls {
			if call.name == "receiveField" {
				expanded = true
				if call.typeNode != nil || call.metadataText != `{kind: 2, typeName: "DirectAccount['carrier']"}` {
					t.Errorf("reconstructed ReceiveType should stay unknown: %+v", call)
				}
			} else if expected, ok := want[call.typeText]; ok {
				if call.metadataText != expected {
					t.Errorf("%s<%s> metadata = %s, want %s", call.name, call.typeText, call.metadataText, expected)
				}
				delete(want, call.typeText)
			}
		}
	}
	if !expanded || len(want) != 0 {
		t.Fatalf("missing call metadata: expanded=%v, remaining=%v", expanded, want)
	}
}

func TestIndexedAccessRecursiveArray(t *testing.T) {
	files := indexedAccessFixtureFiles()
	files["node_modules/@scope/direct/index.d.ts"] = `export type Recursive = Recursive[];`
	files["consumer.ts"] = `
import type { Recursive } from '@scope/direct';
type LocalRecursive = LocalRecursive[];
export class RecursiveHolder {
    length: Recursive['length'];
    element: Recursive[number];
    localLength: LocalRecursive['length'];
}
`
	reg := loadIndexedAccessFixture(t, files)
	for _, prop := range []string{"length", "localLength"} {
		if got := classProperty(t, reg, "RecursiveHolder", prop); got != "{kind: 7}" {
			t.Errorf("%s = %s, want number", prop, got)
		}
	}
	got := classProperty(t, reg, "RecursiveHolder", "element")
	assertContainsAll(t, got, "{kind: 14, type: {kind: 2}}")
}

func TestIndexedAccessEmissionUsesConsumerBindings(t *testing.T) {
	for _, prefix := range []string{"", "node_modules/@scope/direct/"} {
		t.Run("foundation at "+prefix+"node_modules", func(t *testing.T) {
			files := map[string]string{
				"tsconfig.json": `{"compilerOptions":{"strict":true,"strictPropertyInitialization":false,"target":"ES2022","module":"nodenext","moduleResolution":"nodenext"},"include":["*.ts"],"reflection":true}`,
				"package.json":  `{"type":"module"}`,
				prefix + "node_modules/@zyno-io/ts-server-foundation/package.json": `{"types":"index.d.ts","main":"absent.js"}`,
				prefix + "node_modules/@zyno-io/ts-server-foundation/index.d.ts":   indexedAccessFoundationTypes,
				"node_modules/@scope/direct/package.json":                          `{"types":"index.d.ts"}`,
				"node_modules/@scope/direct/rules.d.ts":                            `export declare function check(value: unknown): boolean;`,
				"node_modules/@scope/direct/index.d.ts": `
import type { HasDefault, Validate } from '@zyno-io/ts-server-foundation';
import type * as Rules from './rules';
declare class Owner { externalId: string; }
export declare class External {
    marked: ('z' | 'a') & HasDefault;
    custom: string & Validate<typeof Rules.check>;
    owner: Owner;
    created: Date;
}
`,
				"consumer.ts": `
import type { External } from '@scope/direct';
export class Owner { localId: number; }
export class Date { localDate: string; }
export class Holder {
    marked: External['marked'];
    custom: External['custom'];
    owner: External['owner'];
    created: External['created'];
}
`,
				"shadowed.ts": `
import type { External } from '@scope/direct';
const gl\u006fbalThis = { Date: class WrongDate {} };
export class Shadowed {
    created: External['created'];
}
void globalThis;
`,
			}
			root := writeIndexedAccessFixture(t, files)
			first, _ := compileFixture(t, root, filepath.Join(root, "first"))
			second, _ := compileFixture(t, root, filepath.Join(root, "second"))
			for name, js := range first {
				if second[name] != js {
					t.Fatalf("%s emission is unstable:\n%s\n%s", name, firstDifference(js, second[name]), firstDifference(second[name], js))
				}
				for _, ref := range []string{foundationPackageSpec, "@scope/direct", "Rules.check", indexedDatePlaceholderName} {
					assertNotContains(t, js, ref)
				}
			}
			assertContainsAll(t, first["consumer.js"], "tsf:hasDefault", "externalId", "() => globalThis.Date")
			if got := strings.Count(first["consumer.js"], "() => Owner"); got != 1 {
				t.Fatalf("emitted %d Owner thunks, want one for the local class's own metadata", got)
			}
			assertNotContains(t, first["shadowed.js"], "() => globalThis.Date")
		})
	}
}
