package main

import (
	"fmt"
	"strings"
	"testing"

	shimast "github.com/microsoft/typescript-go/shim/ast"
)

func TestIndexedAccessWireShapes(t *testing.T) {
	files := indexedAccessFixtureFiles()
	files["node_modules/@scope/direct/index.d.ts"] = `
export enum A { Same = 'same', One = 'one' }
export enum C { Third = 'three' }
export enum Numeric { One = 1, Two = 2 }
export enum StringStatus { One = '1', Two = 'two' }
export enum B { Same = 'same', Two = 'two' }
export enum Mixed { Text = '1', Number = 1 }
export enum MixedHex { Text = ' 0x10 ', Number = 16 }
export enum SafeMixed { Text = 'text', Number = 7 }
export enum FileUpload { Yes = 'yes', No = 'no' }
declare class Owner { external: string; }
declare class PackageError extends Error { code: string; }
declare class GetterDto { id: string; get label(): string; }
declare class AccessorsOnly { get label(): string; }
export interface Pkg {
    owner: Owner;
    both: A | B;
    threeEnums: A | B | C;
    singleEnumUnion: A | C;
    booleanBrand: boolean & { readonly __brand: 'Bool' };
    getter: GetterDto;
    onlyGetter: AccessorsOnly;
    tuple: [name: string, count: number];
    tupleUnion: [string] | [string, number];
    ambiguousObjects: { id: string } | { id: string; status?: string };
    exactNumAndStr: Numeric | '1';
    exactTwoEnums: Numeric | StringStatus;
    exactNumAndBroad: Numeric | string;
    stringAfterNumber: number | '42';
    dateOrString: Date | string;
    builtinObject: object;
    emptyObject: {};
    anyValue: any;
    unknownValue: unknown;
    voidValue: void;
    neverValue: never;
    literalMix: 'one' | 2;
    invalidArray: readonly { id: string }[];
    arrayUnion: string[] | number[];
    numberList: 7 | 2;
    dates: readonly (Date | null)[];
    dateMaybe: Date | null;
    markerDate: Date & { readonly __brand: 'DateBrand' };
    big: bigint;
    undefinedValue: undefined;
    nullValue: null;
    enumArray: readonly Numeric[];
    overlap: A | 'same';
    mixed: Mixed;
    mixedHex: MixedHex;
    safeMixed: SafeMixed;
    upload: FileUpload;
    array: readonly string[];
    brand: string & { readonly __brand: 'ID' };
    brandUnion: ('one' | 'two') & { readonly __brand: 'ID' };
    ambiguousBrand: string & { extra: string };
    error: Error;
    derivedError: PackageError;
    map: Map<string, number>;
    set: Set<string>;
    regexp: RegExp;
    promise: Promise<string>;
    typedArray: Uint8Array;
    date: Date;
    nested: { ok: string; error: Error };
}
`
	files["consumer.ts"] = `
import type { Pkg } from '@scope/direct';
export class Owner { existing: number; packageOwner: Pkg['owner']; }
export class Holder {
    owner: Pkg['owner'];
    existingOwner: Owner;
    both: Pkg['both'];
    threeEnums: Pkg['threeEnums'];
    singleEnumUnion: Pkg['singleEnumUnion'];
    booleanBrand: Pkg['booleanBrand'];
    getter: Pkg['getter'];
    onlyGetter: Pkg['onlyGetter'];
    tuple: Pkg['tuple'];
    tupleUnion: Pkg['tupleUnion'];
    ambiguousObjects: Pkg['ambiguousObjects'];
    exactNumAndStr: Pkg['exactNumAndStr'];
    exactTwoEnums: Pkg['exactTwoEnums'];
    exactNumAndBroad: Pkg['exactNumAndBroad'];
    stringAfterNumber: Pkg['stringAfterNumber'];
    dateOrString: Pkg['dateOrString'];
    builtinObject: Pkg['builtinObject'];
    emptyObject: Pkg['emptyObject'];
    anyValue: Pkg['anyValue'];
    unknownValue: Pkg['unknownValue'];
    voidValue: Pkg['voidValue'];
    neverValue: Pkg['neverValue'];
    literalMix: Pkg['literalMix'];
    invalidArray: Pkg['invalidArray'];
    arrayUnion: Pkg['arrayUnion'];
    numberList: Pkg['numberList'];
    dates: Pkg['dates'];
    dateMaybe: Pkg['dateMaybe'];
    markerDate: Pkg['markerDate'];
    big: Pkg['big'];
    undefinedValue: Pkg['undefinedValue'];
    nullValue: Pkg['nullValue'];
    enumArray: Pkg['enumArray'];
    overlap: Pkg['overlap'];
    mixed: Pkg['mixed'];
    mixedHex: Pkg['mixedHex'];
    safeMixed: Pkg['safeMixed'];
    upload: Pkg['upload'];
    array: Pkg['array'];
    brand: Pkg['brand'];
    brandUnion: Pkg['brandUnion'];
    ambiguousBrand: Pkg['ambiguousBrand'];
    error: Pkg['error'];
    derivedError: Pkg['derivedError'];
    map: Pkg['map'];
    set: Pkg['set'];
    regexp: Pkg['regexp'];
    promise: Pkg['promise'];
    typedArray: Pkg['typedArray'];
    date: Pkg['date'];
    nested: Pkg['nested'];
}
`
	reg := loadIndexedAccessFixture(t, files)
	for _, name := range []string{
		"owner", "overlap", "threeEnums", "mixed", "mixedHex", "safeMixed", "ambiguousBrand",
		"error", "derivedError", "map", "set", "regexp", "promise", "typedArray", "nested",
		"getter", "onlyGetter", "tuple", "tupleUnion", "ambiguousObjects", "exactNumAndStr",
		"exactTwoEnums", "exactNumAndBroad", "stringAfterNumber", "dateOrString", "builtinObject",
		"emptyObject", "anyValue", "unknownValue", "voidValue", "neverValue", "literalMix",
		"invalidArray", "arrayUnion", "markerDate",
	} {
		assertIndexedAccessUnknown(t, reg, "Holder", name, "Pkg['"+name+"']")
	}
	for name, want := range map[string]string{
		"upload":         inlineIndexed(`{kind: 11, typeName: "FileUpload", values: ["yes", "no"]}`),
		"array":          inlineIndexed(`{kind: 14, type: {kind: 6}}`),
		"brand":          inlineIndexed(`{kind: 6}`),
		"booleanBrand":   inlineIndexed(`{kind: 8}`),
		"brandUnion":     inlineIndexed(`{kind: 12, types: [{kind: 10, literal: "one"}, {kind: 10, literal: "two"}]}`),
		"date":           inlineIndexedDate(),
		"numberList":     inlineIndexed(`{kind: 12, types: [{kind: 10, literal: 7}, {kind: 10, literal: 2}]}`),
		"big":            inlineIndexed(`{kind: 9}`),
		"undefinedValue": inlineIndexed(`{kind: 4}`),
		"nullValue":      inlineIndexed(`{kind: 5}`),
		"enumArray":      inlineIndexed(`{kind: 14, type: {kind: 11, typeName: "Numeric", values: [1, 2]}}`),
	} {
		if got := classProperty(t, reg, "Holder", name); withoutIndexedProvenance(got) != want {
			t.Errorf("Holder.%s = %s, want %s", name, got, want)
		}
	}
	var packageOwner string
	for _, info := range reg.orderedFiles() {
		if !info.precompute {
			continue
		}
		if owner, ok := chooseClass(info, "Owner", 0); ok {
			for _, property := range owner.properties {
				if property.name == "packageOwner" {
					packageOwner = property.metadataText
				}
			}
		}
	}
	assertContainsAll(t, packageOwner, `{kind: 2, typeName: "Pkg['owner']"}`)
	assertNotContains(t, packageOwner, "classType")
	assertContainsAll(t, classProperty(t, reg, "Holder", "existingOwner"), "classType")
	assertContainsAll(t, classProperty(t, reg, "Holder", "both"), `typeName: "A"`, `typeName: "B"`, "openApiInline: true")
	assertContainsAll(t, classProperty(t, reg, "Holder", "singleEnumUnion"), `typeName: "A"`, `typeName: "C"`)
	assertContainsAll(t, classProperty(t, reg, "Holder", "both"), `openApiLegacyTypeName: "Pkg['both']"`)
	assertContainsAll(t, classProperty(t, reg, "Holder", "dates"), "{kind: 14", indexedDateExpr, "{kind: 5}", indexedDateGuardName)
	assertContainsAll(t, classProperty(t, reg, "Holder", "dateMaybe"), "{kind: 12", indexedDateExpr, "{kind: 5}", indexedDateGuardName)
}

func TestIndexedAccessWideTupleIndexesAnnotationOnce(t *testing.T) {
	const size = 4000
	files := indexedAccessFixtureFiles()
	var dependency, consumer strings.Builder
	dependency.WriteString("export interface Box {\n")
	consumer.WriteString("import type { Box } from '@scope/direct'; export class Holder { value: [")
	for i := range size {
		fmt.Fprintf(&dependency, "p%d: string;\n", i)
		if i > 0 {
			consumer.WriteString(", ")
		}
		fmt.Fprintf(&consumer, "Box['p%d']", i)
	}
	dependency.WriteString("}")
	consumer.WriteString("]; }")
	files["node_modules/@scope/direct/index.d.ts"] = dependency.String()
	files["consumer.ts"] = consumer.String()
	reg := loadIndexedAccessFixture(t, files)
	prop := reg.classes["Holder"].properties[0]
	if got := strings.Count(prop.metadataText, "{type: {kind: 6, openApiInline: true, openApiLegacyTypeName:"); got != size {
		t.Fatalf("tuple resolved %d of %d entries", got, size)
	}
	index := reg.indexedNodesByAnnotation[prop.typeNode]
	if len(index) != size {
		t.Fatalf("annotation index has %d of %d entries", len(index), size)
	}
	file := shimast.GetSourceFileOfNode(prop.typeNode)
	if got := internalTypeExprForNode(reg.files[file.FileName()], reg, prop.typeText, prop.typeNode, 0); got != prop.metadataText {
		t.Fatal("the cached pass changed the tuple metadata")
	}
}
