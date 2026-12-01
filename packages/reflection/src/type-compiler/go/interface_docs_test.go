package main

import (
	"fmt"
	"runtime"
	"strings"
	"testing"

	shimast "github.com/microsoft/typescript-go/shim/ast"
	shimprinter "github.com/microsoft/typescript-go/shim/printer"
)

const longInterfaceComment = "// A long leading comment places the interface beyond the existing declaration replacement window.\n"

func TestRecoverInterfaceDocs(t *testing.T) {
	const body = `export interface Transfer {
	id: string;
	/**
	 * Transfer in progress, if any.
	 * @unlisted
	 * @deprecated Use transfer status instead.
	 * @sunset 2027-01-01
	 */
	activeTransferId?: string | null;
}
`
	const documentedMembers = `{kind: 18, typeName: "Transfer", types: [{kind: 20, name: "id", type: {kind: 6}, optional: false}, {kind: 20, name: "activeTransferId", type: {kind: 12, types: [{kind: 12, types: [{kind: 6}, {kind: 5}]}, {kind: 4}]}, optional: true, description: "Transfer in progress, if any.", deprecated: "Use transfer status instead.", sunset: "2027-01-01", unlisted: true}]`
	for _, comment := range []struct{ name, prefix, description string }{
		{"line only", longInterfaceComment, ""},
		{"line with short JSDoc", longInterfaceComment, "Transfer metadata."},
		{"long JSDoc", "", "Transfer metadata includes the current identifier and the status of any pending transfer."},
	} {
		prefix, want := comment.prefix, documentedMembers
		if comment.description != "" {
			prefix += "/** " + comment.description + " */\n"
			want += `, description: "` + comment.description + `"`
		}
		want += "}"
		for _, eol := range []struct{ name, newline string }{{"LF", "\n"}, {"CRLF", "\r\n"}} {
			t.Run(comment.name+"/"+eol.name, func(t *testing.T) {
				info, reg := loadJsDocProbe(t, strings.ReplaceAll(prefix+body, "\n", eol.newline))
				decl, ok := chooseInterface(info, "Transfer", 0)
				if !ok || decl.source != "text" {
					t.Fatal("expected the base text-lowered declaration")
				}
				assertInterfaceMetadata(t, reg.interfaceDocs.render(interfaceExprForTest(info, reg, "Transfer"), nil), want)
			})
		}
	}
}

func TestInterfaceDocsRequireAnUnambiguousDeclaration(t *testing.T) {
	const source = `
/** The response contains the primary identifier and the fields available in the public API. */
interface Response {
	/** @unlisted */
	id: string;
}
`
	for _, test := range []struct{ name, conflict string }{
		{"merge", `interface Response { id: string }`},
		{"nested", `namespace Other { export interface Response { id: string } }`},
		{"alias", `namespace Other { export type Response = number }`},
		{"namespace", `namespace Response {}`},
		{"module", `declare module "Response" {}`},
		{"type parameter", `class Echo { echo<Response>(value: Response): Response { return value; } }`},
	} {
		for _, before := range []bool{false, true} {
			t.Run(fmt.Sprintf("%s/conflictFirst=%t", test.name, before), func(t *testing.T) {
				input := source + "\n" + test.conflict
				if before {
					input = test.conflict + "\n" + source
				}
				info, reg := loadJsDocProbe(t, input)
				const want = `{kind: 18, typeName: "Response", types: [{kind: 20, name: "id", type: {kind: 6}, optional: false}]}`
				for _, decl := range info.interfaces["Response"] {
					if decl.source == "text" {
						assertInterfaceMetadata(t, interfaceObjectLiteralExpr(info, reg, "Response", decl, nil), want)
					}
				}
				assertInterfaceMetadata(t, interfaceExprForTest(info, reg, "Response"), want)
			})
		}
	}
}

func TestInterfaceDocRecoveryKeepsLegacyMemberShapes(t *testing.T) {
	info, reg := loadJsDocProbe(t, `
/** The constraint deliberately has a property with the same key as the interface body. */
export interface Constrained<T extends { id: string }> {
	/** @unlisted */
	id: number;
}

/** The text parser preserves spaces before the optional marker and a tab after readonly. */
export interface Spellings {
	/** @unlisted */
	id ?: string;
	untagged: string;
	/** @unlisted */
	readonly	value: number;
}

`+longInterfaceComment+`export interface Escaped {
	/** @unlisted */
	\u0061: string;
	ordinary: number;
}

export interface Example {
	/** Actual value. */
	value: string;
}
const sample = `+"`"+`
export interface Example { value: number }
`+"`"+`;

export interface Identifieré { value: string }
export interface Identifier$ { value: number }

/*
interface BlockExample { value: boolean }
*/
export interface BlockExample {
	/** Current property. */
	value: string;
}
`)
	for _, test := range []struct{ name, want string }{
		{"Constrained", `{kind: 18, typeName: "Constrained", types: [{kind: 20, name: "id", type: {kind: 6}, optional: false}]}`},
		{"Spellings", `{kind: 18, typeName: "Spellings", types: [{kind: 20, name: "id ", type: {kind: 12, types: [{kind: 6}, {kind: 4}]}, optional: true}, {kind: 20, name: "untagged", type: {kind: 6}, optional: false}, {kind: 20, name: "readonly\tvalue", type: {kind: 7}, optional: false}]}`},
		{"Escaped", `{kind: 18, typeName: "Escaped", types: [{kind: 20, name: "\\u0061", type: {kind: 6}, optional: false}, {kind: 20, name: "ordinary", type: {kind: 7}, optional: false}]}`},
		{"Example", `{kind: 18, typeName: "Example", types: [{kind: 20, name: "value", type: {kind: 7}, optional: false}]}`},
		{"Identifier", `{kind: 18, typeName: "Identifier", types: [{kind: 20, name: "value", type: {kind: 7}, optional: false}]}`},
		{"Identifieré", `{kind: 18, typeName: "Identifieré", types: [{kind: 20, name: "value", type: {kind: 6}, optional: false}]}`},
		{"Identifier$", `{kind: 18, typeName: "Identifier$", types: [{kind: 20, name: "value", type: {kind: 7}, optional: false}]}`},
		{"BlockExample", `{kind: 18, typeName: "BlockExample", types: [{kind: 20, name: "value", type: {kind: 6}, optional: false}]}`},
	} {
		t.Run(test.name, func(t *testing.T) {
			assertInterfaceMetadata(t, interfaceExprForTest(info, reg, test.name), test.want)
		})
	}
}

func TestInterfaceDocRecoveryKeepsLegacyExportsAndMerges(t *testing.T) {
	for _, separator := range []string{"\n", " "} {
		t.Run(fmt.Sprintf("separator=%q", separator), func(t *testing.T) {
			info, reg := loadJsDocProbe(t, longInterfaceComment+`export interface Shift { a: string }`+separator+`export interface Shift { b ?: string }
export /* This comment is intentionally longer than sixty-four bytes and splits the export declaration. */
interface ExportSplit { id: string }

/** The default interface can be exported with the modifiers and the interface keyword on separate lines. */
export default
interface DefaultSplit {
	/** Default identifier. */
	id: string;
}
`)
			assertInterfaceMetadata(t, reg.interfaceDocs.render(aliasMetadataExpression(info, reg), nil),
				`{"DefaultSplit": {kind: 18, typeName: "DefaultSplit", types: [{kind: 20, name: "id", type: {kind: 6}, optional: false, description: "Default identifier."}], description: "The default interface can be exported with the modifiers and the interface keyword on separate lines."}, "ExportSplit": {kind: 18, typeName: "ExportSplit", types: [{kind: 20, name: "id", type: {kind: 6}, optional: false}]}, "Shift": {kind: 18, typeName: "Shift", types: [{kind: 20, name: "b ", type: {kind: 12, types: [{kind: 6}, {kind: 4}]}, optional: true}]}}`)
		})
	}
}

func TestInterfaceDocRecoveryKeepsLegacyScopeOutputs(t *testing.T) {
	info, reg := loadJsDocProbe(t, `
export interface Shared { id: string }
export namespace Internal {
	`+longInterfaceComment+`export interface Shared {
		/** @unlisted */
		id: string;
	}
	export class Local { item!: Shared }
}
export class Public { item!: Shared }
export class Qualified { item!: Internal.Shared }

`+longInterfaceComment+`interface Input {
	/** @unlisted */
	value: string;
}
interface Box<T> { item: T }
type Alias<T> = { item: T }
export namespace Other {
	export interface Input { value: number }
	export class GenericConsumer { a!: Box<Input>; b!: Alias<Input> }
}
export class PublicGeneric { a!: Box<Input>; b!: Alias<Input> }

export interface Value {
	/** @unlisted */
	secret: string;
}
export namespace Inner {
	export interface Value { plain: number }
	export interface Dictionary { [key: string]: Value }
	export interface Wrapper { dictionary: Dictionary }
}
export class DictConsumer { item!: Inner.Dictionary; wrapper!: Inner.Wrapper }
`)
	const shared = `{kind: 18, typeName: "Shared", types: [{kind: 20, name: "id", type: {kind: 6}, optional: false}]}`
	// Either registration order sees the same untagged component input as the base.
	assertInterfaceMetadata(t, classProperty(t, reg, "Public", "item"), shared)
	assertInterfaceMetadata(t, classProperty(t, reg, "Local", "item"), shared)
	assertContainsAll(t, classProperty(t, reg, "Qualified", "item"), `{kind: 16, typeName: "Internal.Shared"`)
	const item = `{kind: 20, name: "item", type: {kind: 18, typeName: "Input", types: [{kind: 20, name: "value", type: {kind: 7}, optional: false}]}, optional: false}`
	for _, consumer := range []string{"GenericConsumer", "PublicGeneric"} {
		assertInterfaceMetadata(t, classProperty(t, reg, consumer, "a"), `{kind: 18, typeName: "Box", types: [`+item+`]}`)
		assertInterfaceMetadata(t, classProperty(t, reg, consumer, "b"), `{kind: 18, types: [`+item+`], typeName: "Alias"}`)
	}
	for _, field := range []struct{ name, typeName string }{{"item", "Inner.Dictionary"}, {"wrapper", "Inner.Wrapper"}} {
		got := classProperty(t, reg, "DictConsumer", field.name)
		assertContainsAll(t, got, `{kind: 16, typeName: "`+field.typeName+`"`)
		if strings.Contains(got, "unlisted") {
			t.Fatalf("unexpected index signature docs in %s", got)
		}
	}
	assertInterfaceMetadata(t, interfaceExprForTest(info, reg, "Dictionary"),
		`{kind: 18, typeName: "Dictionary", types: [], index: {kind: 18, typeName: "Value", types: [{kind: 20, name: "plain", type: {kind: 7}, optional: false}]}}`)
}

func TestInterfaceDocRecoveryKeepsLegacyMethodAndBarrelTypes(t *testing.T) {
	_, reg := loadJsDocProbe(t, longInterfaceComment+`interface Value {
	/** @unlisted */
	id: number;
}
export class MethodConsumer {
	id<Value>(param: Value): Value { return param; }
}
`)
	method := reg.classes["MethodConsumer"].methods[0]
	const want = `{kind: 18, typeName: "Value", types: [{kind: 20, name: "id", type: {kind: 7}, optional: false}]}`
	assertInterfaceMetadata(t, method.params[0].metadataText, want)
	assertInterfaceMetadata(t, method.returnMetadataText, want)

	barrel := loadAliasFixture(t, map[string]string{
		"origin.ts":   `export interface Shared { right: number }`,
		"barrel.ts":   "interface Shared { wrong: boolean }\nexport type { Shared } from './origin';",
		"consumer.ts": "import type { Shared } from './barrel';\nexport class Consumer { item!: Shared }",
	})
	assertInterfaceMetadata(t, classProperty(t, barrel, "Consumer", "item"),
		`{kind: 18, typeName: "Shared", types: [{kind: 20, name: "wrong", type: {kind: 8}, optional: false}]}`)
}

func TestInterfaceDocRecoveryKeepsLegacyFailures(t *testing.T) {
	info, reg := loadJsDocProbe(t, longInterfaceComment+`export interface Quoted {
	/** @unlisted */
	'a:b': string;
	ordinary: number;
}
`)
	expr := aliasMetadataExpression(info, reg)
	if strings.Contains(expr, "unlisted") {
		t.Fatalf("ambiguous quoted member gained a tag: %s", expr)
	}
	if _, err := parseExpressionTemplate(expr); err == nil {
		t.Fatalf("expected the base's failure to parse metadata for the quoted colon: %s", expr)
	}

	for _, array := range []bool{false, true} {
		t.Run(fmt.Sprintf("syntheticArray=%t", array), func(t *testing.T) {
			defer func() {
				err, ok := recover().(runtime.Error)
				if !ok || !strings.Contains(err.Error(), "slice bounds out of range") {
					t.Fatalf("expected the base's source slicing error, got %v", err)
				}
			}()
			file := parseTestSourceFile(t, "/project/synthetic.ts", "")
			factory := shimprinter.NewEmitContext().Factory
			valueType := factory.NewKeywordTypeNode(shimast.KindStringKeyword)
			if array {
				valueType = factory.NewArrayTypeNode(valueType)
			}
			member := factory.NewPropertySignatureDeclaration(nil, factory.NewIdentifier("value"), nil, valueType, nil)
			node := factory.NewInterfaceDeclaration(nil, factory.NewIdentifier("Generated"), nil, nil, factory.NewNodeList([]*shimast.Node{member}))
			file.Statements.Nodes = append(file.Statements.Nodes, node)
			collectAstDeclarations(&fileInfo{file: file, interfaces: map[string][]interfaceInfo{}}, &registry{})
		})
	}
}

func assertInterfaceMetadata(t *testing.T, got, want string) {
	t.Helper()
	if got != want {
		t.Fatalf("got  %s\nwant %s", got, want)
	}
}
