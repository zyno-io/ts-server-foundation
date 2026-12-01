package main

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestRecoveredInterfaceDocsRequireAProgramUniqueName(t *testing.T) {
	const tagged = `interface Shared {
	/** @unlisted */
	id: string;
}
`
	const want = `{kind: 18, typeName: "Shared", types: [{kind: 20, name: "id", type: {kind: 6}, optional: false}]}`
	for _, fixture := range []struct {
		name      string
		files     map[string]string
		consumers []string
	}{
		{
			name: "barrel",
			files: map[string]string{
				"barrel.ts":   longInterfaceComment + tagged + "export type { Shared } from './origin';",
				"origin.ts":   "export interface Shared { id: string }",
				"consumer.ts": "import type { Shared } from './barrel';\nexport class Consumer { item!: Shared }",
			},
			consumers: []string{"Consumer"},
		},
		{
			name: "renamed export",
			files: map[string]string{
				"barrel.ts":   longInterfaceComment + tagged + "export type { Origin as Shared } from './origin';",
				"origin.ts":   "export interface Origin { id: string }",
				"consumer.ts": "import type { Shared } from './barrel';\nexport class Consumer { item!: Shared }",
			},
			consumers: []string{"Consumer"},
		},
		{
			name: "same OpenAPI component",
			files: map[string]string{
				"private.ts": longInterfaceComment + "export " + tagged + "export class Internal { item!: Shared }",
				"public.ts":  "export interface Shared { id: string }\nexport class Public { item!: Shared }",
			},
			consumers: []string{"Internal", "Public"},
		},
		{
			name: "global augmentation",
			files: map[string]string{
				"script.ts":   longInterfaceComment + tagged + "class Consumer { item!: Shared }",
				"global.d.ts": "export {};\ndeclare global { interface Shared { visible: boolean } }",
			},
			consumers: []string{"Consumer"},
		},
		{
			name: "module augmentation",
			files: map[string]string{
				"dto.ts":       longInterfaceComment + "export " + tagged + "export class Original { item!: Shared }",
				"extension.ts": "import type { Shared } from './dto';\ndeclare module './dto' { interface Shared { visible: boolean } }\nexport class Extended { item!: Shared }",
			},
			consumers: []string{"Original", "Extended"},
		},
	} {
		t.Run(fixture.name, func(t *testing.T) {
			reg := loadAliasFixture(t, fixture.files)
			for _, consumer := range fixture.consumers {
				// These are the exact component inputs supplied in either OpenAPI registration order.
				expected := want
				if consumer == "Extended" {
					expected = `{kind: 18, typeName: "Shared", types: [{kind: 20, name: "visible", type: {kind: 8}, optional: false}]}`
				}
				assertInterfaceMetadata(t, classProperty(t, reg, consumer, "item"), expected)
			}
			for _, info := range reg.orderedFiles() {
				if metadata := aliasMetadataExpression(info, reg); strings.Contains(metadata, "unlisted") {
					t.Fatalf("a competing declaration supplied recovered docs to the alias table: %s", metadata)
				}
			}
		})
	}
}

func TestRecoveredInterfaceDocsRequireMatchingMemberSpans(t *testing.T) {
	info, reg := loadJsDocProbe(t, longInterfaceComment+`export interface Fields {
	x: 'prefix\'; y: string; (ignored';
	/** @unlisted */
	y: number;
}
`)
	got := interfaceExprForTest(info, reg, "Fields")
	assertContainsAll(t, got, `name: "y", type: {kind: 6}`)
	if strings.Contains(got, "unlisted") {
		t.Fatalf("transferred a tag to a property parsed from inside a string: %s", got)
	}
}

func TestRecoveredInterfaceDocsUseTheActualCommentOpener(t *testing.T) {
	const body = `
	id: string;
}
`
	comment := "\n\t// A preceding comment also contains /**\n\t/**\n" +
		"\t * Example of how to document another interface:\n\t *\n\t * ```ts\n\t * /**\n\t * @unlisted\n\t * ```\n\t */"
	source := longInterfaceComment + "export interface Recovered {" + comment + body +
		"export interface Existing {" + comment + body
	info, reg := loadJsDocProbe(t, source)
	got := reg.interfaceDocs.render(interfaceExprForTest(info, reg, "Recovered"), nil)
	assertContainsAll(t, got, `description: "Example of how to document another interface:`, `@unlisted`)
	if strings.Contains(got, "unlisted: true") {
		t.Fatalf("the fenced example became a visibility tag: %s", got)
	}
	assertContainsAll(t, interfaceExprForTest(info, reg, "Existing"), `unlisted: true`)
}

func TestOversizedRecoveredInterfaceDocsKeepBaseOutput(t *testing.T) {
	for _, fixture := range []struct {
		name        string
		repetitions int
		export      string
		suffix      string
	}{
		{"exported interface", 51000, "export ", ""},
		{"exported type alias to an interface", 51000, "", "export type Alias = Big;\n"},
		{"exported alias and shared registry", 56000, "export ", "export class Consumer { item!: Big }\n"},
		{"shared registry only", 56000, "", "export class Consumer { item!: Big }\n"},
	} {
		t.Run(fixture.name, func(t *testing.T) {
			root := t.TempDir()
			const config = `{"compilerOptions":{"strict":true,"target":"ES2022","module":"commonjs"},"include":["*.ts"]}`
			if err := os.WriteFile(filepath.Join(root, "tsconfig.json"), []byte(config), 0o600); err != nil {
				t.Fatal(err)
			}
			// A separate alias keeps its docs after Big is omitted across all its uses.
			suffix := fixture.export + "interface Big { id: string }\n" + fixture.suffix +
				longInterfaceComment + "export interface Small {\n/** Small identifier. */\nid: string;\n}\n"
			source := filepath.Join(root, "source.ts")
			write := func(text string) {
				t.Helper()
				if err := os.WriteFile(source, []byte(text), 0o600); err != nil {
					t.Fatal(err)
				}
			}
			write(suffix)
			base, _ := compileFixture(t, root, filepath.Join(root, "base"))
			write("/** " + strings.Repeat("Long documentation. ", fixture.repetitions) + "*/\n" + suffix)
			got, _ := compileFixture(t, root, filepath.Join(root, "after"))
			if !strings.Contains(base["source.js"], "Small identifier.") {
				t.Fatal("the control build should also emit Small's recovered docs")
			}
			if got["source.js"] != base["source.js"] {
				t.Fatalf("oversized recovery changed emitted JavaScript:\n%s", firstDifference(got["source.js"], base["source.js"]))
			}
		})
	}
}

func TestUnusedInterfacesDoNotLoadRecoveredDocs(t *testing.T) {
	info, reg := loadJsDocProbe(t, longInterfaceComment+`interface Unused {
	/** Unused field. */
	id: string;
}
export const value = 1;
`)
	decl, ok := chooseInterface(info, "Unused", 0)
	if !ok || decl.recovery == nil {
		t.Fatal("expected a text declaration eligible for lazy recovery")
	}
	if decl.recovery.checked || decl.recovery.payloads != nil || reg.interfaceDocs.indexed {
		t.Fatal("unused declarations should hold no parsed recovery payloads")
	}
}

func TestUnemittedAliasKeepsOnlyRecoveredDocReferences(t *testing.T) {
	info, reg := loadJsDocProbe(t, longInterfaceComment+`interface UsedOnlyByAlias {
	/** Unused field. */
	id: string;
}
export type Alias = UsedOnlyByAlias;
`)
	decl, ok := chooseInterface(info, "UsedOnlyByAlias", 0)
	if !ok || decl.recovery == nil {
		t.Fatal("expected a recovery candidate")
	}
	if _, err := buildEmissionPlans(reg, nil, false, true); err != nil {
		t.Fatal(err)
	}
	if decl.recovery.payloads != nil {
		t.Fatal("an unemitted alias should hold no parsed recovery payloads")
	}
}

func TestRecoveredInterfaceDocsIgnoreTextOnlyImports(t *testing.T) {
	for _, fake := range []string{
		"// import type { InternalContact as ContactResponse } from './private';",
		`const oldImport = "import type { InternalContact as ContactResponse } from './private';";`,
		"const oldImport = `import type { InternalContact as ContactResponse } from './private';`;",
	} {
		t.Run(fake[:2], func(t *testing.T) {
			reg := loadAliasFixture(t, map[string]string{
				"private.ts": longInterfaceComment + "export interface InternalContact {\n/** @unlisted */\nid: string;\n}",
				"public.ts":  "export interface PublicContact { id: string }",
				"consumer.ts": "import type { PublicContact as ContactResponse } from './public';\n" + fake +
					"\nexport class Consumer { result!: ContactResponse; }",
			})
			assertNotContains(t, classProperty(t, reg, "Consumer", "result"), recoveredDocStart)
			assertNotContains(t, classProperty(t, reg, "Consumer", "result"), "unlisted")
		})
	}
}

func TestRecoveredInterfaceDocsAvoidSameNamedNestedClasses(t *testing.T) {
	reg := loadAliasFixture(t, map[string]string{
		"private.ts": longInterfaceComment + "interface InternalContact {\n/** @unlisted */\nid: string;\n}\n" +
			"export class Entry { item!: InternalContact; }\nexport class UniqueEntry { item!: InternalContact; }",
		"public.ts": "interface PublicContact { id: string }\nexport class Entry { item!: PublicContact; }",
	})
	count := 0
	for _, file := range reg.orderedFiles() {
		for _, class := range file.classes {
			if class.name == "Entry" {
				count++
				assertNotContains(t, class.properties[0].metadataText, recoveredDocStart)
				assertNotContains(t, class.properties[0].metadataText, "unlisted")
			}
		}
	}
	if count != 2 {
		t.Fatalf("expected both Entry declarations, got %d", count)
	}
	got := reg.interfaceDocs.render(classProperty(t, reg, "UniqueEntry", "item"), nil)
	assertContainsAll(t, got, "unlisted: true")
}

func TestRecoveredInterfaceDocsAvoidAmbiguousRecursiveGenerics(t *testing.T) {
	reg := loadAliasFixture(t, map[string]string{
		"fixture.ts": "interface Envelope<T> { data: T }\ninterface PublicEntry { id: string }\n" +
			longInterfaceComment + "interface AdminEntry {\n/** @unlisted */\nid: string;\nchild?: Envelope<PublicEntry>;\n}\n" +
			"export class Consumer { result!: Envelope<AdminEntry>; standalone!: AdminEntry; }",
	})
	got := classProperty(t, reg, "Consumer", "result")
	assertContainsAll(t, got, `{kind: 2, typeName: "Envelope"}`)
	assertNotContains(t, got, recoveredDocStart)
	assertNotContains(t, got, "unlisted")
	got = reg.interfaceDocs.render(classProperty(t, reg, "Consumer", "standalone"), nil)
	assertContainsAll(t, got, "unlisted: true")
}

func TestRecoveredInterfaceDocsAvoidSharedOpenAPINames(t *testing.T) {
	internal := longInterfaceComment + "export interface InternalContact {\n/** @unlisted */\nid: string;\n}"
	reg := loadAliasFixture(t, map[string]string{
		"private.ts": internal,
		"public.ts":  "export interface PublicContact { id: string }",
		"consumer.ts": `
import type { InternalContact as Response } from './private';
import type { PublicContact } from './public';
type ApiName<T extends string> = {};
export class Consumer {
	implicit!: Response;
	explicit!: Response & ApiName<'SharedResult'>;
	other!: PublicContact & ApiName<'SharedResult'>;
	unique!: Response & ApiName<'UniqueResult'>;
}
`,
	})
	for _, field := range []string{"explicit", "other"} {
		got := classProperty(t, reg, "Consumer", field)
		assertContainsAll(t, got, `"openapi:name": {kind: 10, literal: "SharedResult"}`)
		assertNotContains(t, got, recoveredDocStart)
	}
	got := reg.interfaceDocs.render(classProperty(t, reg, "Consumer", "unique"), nil)
	assertContainsAll(t, got, "unlisted: true")

	reg = loadAliasFixture(t, map[string]string{
		"private.ts":  internal,
		"public.ts":   "export interface PublicContact { id: string }",
		"internal.ts": "import type { InternalContact as Response } from './private';\nexport class Internal { item!: Response; }",
		"external.ts": "import type { PublicContact as Response } from './public';\nexport class External { item!: Response; }",
	})
	for _, class := range []string{"Internal", "External"} {
		got := classProperty(t, reg, class, "item")
		assertContainsAll(t, got, `typeName: "Response"`)
		assertNotContains(t, got, recoveredDocStart)
	}
}
