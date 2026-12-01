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
export enum B { Same = 'same', Two = 'two' }
export enum Mixed { Text = '1', Number = 1 }
export enum MixedHex { Text = ' 0x10 ', Number = 16 }
export enum SafeMixed { Text = 'text', Number = 7 }
export enum FileUpload { Yes = 'yes', No = 'no' }
declare class Owner { external: string; }
declare class PackageError extends Error { code: string; }
export interface Pkg {
    owner: Owner;
    both: A | B;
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
	for _, name := range []string{"mixed", "mixedHex", "ambiguousBrand", "error", "derivedError", "map", "set", "regexp", "promise", "typedArray", "nested"} {
		assertIndexedAccessUnknown(t, reg, "Holder", name, "Pkg['"+name+"']")
	}
	for name, want := range map[string]string{
		"owner":      inlineIndexed(`{kind: 18, typeName: "Owner", types: [{kind: 20, name: "external", type: {kind: 6}, optional: false}]}`),
		"safeMixed":  inlineIndexed(`{kind: 11, typeName: "SafeMixed", values: ["text", 7]}`),
		"upload":     inlineIndexed(`{kind: 11, typeName: "FileUpload", values: ["yes", "no"]}`),
		"array":      inlineIndexed(`{kind: 14, type: {kind: 6}}`),
		"brand":      inlineIndexed(`{kind: 6}`),
		"brandUnion": inlineIndexed(`{kind: 12, types: [{kind: 10, literal: "one"}, {kind: 10, literal: "two"}]}`),
		"date":       indexedDatePlaceholderName + "()",
	} {
		if got := classProperty(t, reg, "Holder", name); got != want {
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
	assertContainsAll(t, packageOwner, `name: "external"`, "openApiInline: true")
	assertNotContains(t, packageOwner, "classType")
	assertContainsAll(t, classProperty(t, reg, "Holder", "existingOwner"), "classType")
	assertContainsAll(t, classProperty(t, reg, "Holder", "both"), `typeName: "A"`, `typeName: "B"`, "openApiInline: true")
	assertContainsAll(t, classProperty(t, reg, "Holder", "overlap"), `typeName: "A"`, "openApiInline: true")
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
	if got := strings.Count(prop.metadataText, "{type: {kind: 6, openApiInline: true}}"); got != size {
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
