package main

import (
	"crypto/sha256"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"testing"

	"github.com/samchon/ttsc/packages/ttsc/driver"
)

func writeIndexedAccessFixture(t *testing.T, files map[string]string) string {
	t.Helper()
	root := t.TempDir()
	if _, ok := files["tsconfig.json"]; !ok {
		files["tsconfig.json"] = `{"compilerOptions": {"strict": true, "strictPropertyInitialization": false, "target": "ES2022", "module": "nodenext", "moduleResolution": "nodenext", "experimentalDecorators": true}, "include": ["*.ts"], "reflection": true}`
	}
	for name, source := range files {
		path := filepath.Join(root, name)
		if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, []byte(source), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	return root
}

func loadIndexedAccessFixture(t *testing.T, files map[string]string) *registry {
	t.Helper()
	root := writeIndexedAccessFixture(t, files)
	program, diagnostics, err := driver.LoadProgram(root, "tsconfig.json", driver.LoadProgramOptions{SingleThreaded: true})
	if err != nil || len(diagnostics) != 0 {
		t.Fatalf("load: %v %v", err, diagnostics)
	}
	t.Cleanup(func() { _ = program.Close() })
	if diagnostics := program.Diagnostics(); len(diagnostics) != 0 {
		t.Fatalf("diagnostics: %v", diagnostics)
	}
	return collectRegistry(program, root, true, true)
}

// The entity shape every variant indexes into. Base, Tier, Owner and Settings are declared next to
// it, and Region in a module that it imports. The literal unions are not in alphabetical order, so
// the tests see whether source order is kept.
const indexedAccessEntityBody = `
	carrier: 'twilio' | 'telnyx';
	count: number;
	flag: boolean;
	tier: Tier;
	owner: Owner;
	settings: Settings;
	maybe: 'a' | 'b' | null;
	createdAt: Date;
	tags: string[];
	note?: string;
	region: Region;
	method: ('phone' | 'browser') & HasDefault;
`

// Each consumer property indexes one entity variant. The variant prefixes are:
//   - same: a class in the consumer's own file;
//   - local: a class imported directly from a project module;
//   - barrel: the same class imported through a project barrel (`export *`);
//   - direct: a class declared in a package's entry .d.ts;
//   - pkg: a class in a package's compiled .d.ts, reached through the package's barrels.
const indexedAccessConsumerBody = `
	sameCarrier: SameAccount['carrier'];
	sameTier: SameAccount['tier'];
	localCarrier: LocalAccount['carrier'];
	localCount: LocalAccount['count'];
	localTier: LocalAccount['tier'];
	localOwner: LocalAccount['owner'];
	localTheme: LocalAccount['settings']['theme'];
	localUnion: LocalAccount['carrier'] | null;
	localMaybe: LocalAccount['maybe'];
	localNonNull: NonNullable<LocalAccount['maybe']>;
	localDate: LocalAccount['createdAt'];
	localTag: LocalAccount['tags'][number];
	localIface: ILocalSettings['theme'];
	localNote: LocalAccount['note'];
	localRegion: LocalAccount['region'];
	localInherited: LocalAccount['inherited'];
	localMethod: LocalAccount['method'];
	barrelCarrier: BarrelAccount['carrier'];
	directCarrier: DirectAccount['carrier'];
	pkgCarrier: PkgAccount['carrier'];
	pkgCount: PkgAccount['count'];
	pkgFlag: PkgAccount['flag'];
	pkgTier: PkgAccount['tier'];
	pkgOwner: PkgAccount['owner'];
	pkgNote: PkgAccount['note'];
	pkgTheme: PkgAccount['settings']['theme'];
	pkgUnion: PkgAccount['carrier'] | null;
	pkgMaybe: PkgAccount['maybe'];
	pkgNonNull: NonNullable<PkgAccount['maybe']>;
	pkgDate: PkgAccount['createdAt'];
	pkgTag: PkgAccount['tags'][number];
	pkgIface: IPkgSettings['theme'];
	pkgRegion: PkgAccount['region'];
	pkgInherited: PkgAccount['inherited'];
	pkgUpdatedAt: PkgAccount['updatedAt'];
	pkgMethod: PkgAccount['method'];
`

func indexedAccessFixtureFiles() map[string]string {
	return map[string]string{
		"node_modules/@zyno-io/ts-server-foundation/package.json": `{"name": "@zyno-io/ts-server-foundation", "version": "1.0.0", "types": "index.d.ts"}`,
		"node_modules/@zyno-io/ts-server-foundation/index.d.ts": `export declare const http: { GET(): MethodDecorator };
export type HasDefault = { readonly __tsfHasDefault?: true };`,
		"node_modules/@scope/entities/package.json":        `{"name": "@scope/entities", "version": "1.0.0", "types": "dist/index.d.ts"}`,
		"node_modules/@scope/entities/dist/index.d.ts":     `export * from './db';`,
		"node_modules/@scope/entities/dist/db/index.d.ts":  `export * from './Account.entity';`,
		"node_modules/@scope/entities/dist/db/Region.d.ts": `export declare class Region { code: string; }`,
		"node_modules/@scope/entities/dist/db/Account.entity.d.ts": `
import { HasDefault } from '@zyno-io/ts-server-foundation';
import { Region } from './Region';
export declare enum Tier { Free = "free", Pro = "pro" }
export declare class Owner { id: string; }
export interface Settings { theme: 'dark' | 'light'; }
export declare class Base { inherited: 'y' | 'x'; updatedAt: Date; }
export declare class PkgAccount extends Base {` + indexedAccessEntityBody + `}
`,
		"node_modules/@scope/direct/package.json": `{"name": "@scope/direct", "version": "1.0.0", "types": "index.d.ts"}`,
		"node_modules/@scope/direct/index.d.ts":   `export declare class DirectAccount { carrier: 'twilio' | 'telnyx'; }`,
		"region.ts":                               `export class Region { code: string; }`,
		"local-entity.ts": `
import { HasDefault } from '@zyno-io/ts-server-foundation';
import { Region } from './region';
export enum Tier { Free = 'free', Pro = 'pro' }
export class Owner { id: string; }
export interface Settings { theme: 'dark' | 'light'; }
export class Base { inherited: 'y' | 'x'; updatedAt: Date; }
export class LocalAccount extends Base {` + indexedAccessEntityBody + `}
`,
		"local-barrel.ts": `export * from './local-entity';`,
		"consumer.ts": `
import { http } from '@zyno-io/ts-server-foundation';
import { PkgAccount, Settings as IPkgSettings } from '@scope/entities';
import { DirectAccount } from '@scope/direct';
import { LocalAccount, Settings as ILocalSettings } from './local-entity';
import { LocalAccount as BarrelAccount } from './local-barrel';

enum SameTier { Free = 'free', Pro = 'pro' }
class SameAccount {
	carrier: 'twilio' | 'telnyx';
	tier: SameTier;
}

export class Holder {` + indexedAccessConsumerBody + `}

interface IResponse {` + indexedAccessConsumerBody + `}

export type ExportedResponse = {` + indexedAccessConsumerBody + `};

export class Controller {
	@http.GET()
	list(): Promise<IResponse[]> { return null as never; }
	@http.GET()
	exported(): Promise<ExportedResponse> { return null as never; }
}
`,
	}
}

const (
	indexedCarrier   = `{kind: 12, types: [{kind: 10, literal: "twilio"}, {kind: 10, literal: "telnyx"}]}`
	indexedTheme     = `{kind: 12, types: [{kind: 10, literal: "dark"}, {kind: 10, literal: "light"}]}`
	indexedMaybe     = `{kind: 12, types: [{kind: 10, literal: "a"}, {kind: 10, literal: "b"}, {kind: 5}]}`
	indexedNonNull   = `{kind: 12, types: [{kind: 10, literal: "a"}, {kind: 10, literal: "b"}]}`
	indexedUnion     = `{kind: 12, types: [` + indexedCarrier + `, {kind: 5}]}`
	indexedTier      = `{kind: 11, typeName: "Tier", values: ["free", "pro"]}`
	indexedInherited = `{kind: 12, types: [{kind: 10, literal: "y"}, {kind: 10, literal: "x"}]}`
	indexedDate      = `{kind: 16, typeName: "Date", classType: () => (typeof Date !== "undefined" ? Date : (typeof exports !== "undefined" ? exports.Date : undefined))}`
	indexedOwner     = `{kind: 16, typeName: "Owner", classType: () => (typeof Owner !== "undefined" ? Owner : (typeof exports !== "undefined" ? exports.Owner : undefined))}`
	indexedRegion    = `{kind: 18, typeName: "Region", types: [{kind: 20, name: "code", type: {kind: 6}, optional: false}]}`
)

// indexedAccessSurfaces returns, for each text-encoder surface of the fixture, the metadata of each
// consumer property: the Holder class's properties, the exported ExportedResponse alias's metadata,
// and the members of the TSF route that returns ExportedResponse.
func indexedAccessSurfaces(t *testing.T, reg *registry) map[string]map[string]string {
	t.Helper()
	surfaces := map[string]map[string]string{"Holder": {}}
	for _, prop := range reg.classes["Holder"].properties {
		surfaces["Holder"][prop.name] = prop.metadataText
	}
	var consumer *fileInfo
	for _, info := range reg.orderedFiles() {
		if filepath.Base(string(info.file.FileName())) == "consumer.ts" {
			consumer = info
		}
	}
	if consumer == nil {
		t.Fatal("consumer.ts was not collected")
	}
	surfaces["alias ExportedResponse"] = indexedAccessMembers(consumer.aliases["ExportedResponse"].metadataText)
	surfaces["route exported()"] = indexedAccessMembers(indexedAccessRoute(t, reg, "Controller", "exported"))
	return surfaces
}

var indexedAccessMemberPattern = regexp.MustCompile(`^\{kind: 20, name: "(\w+)", type: (.*), optional: (?:true|false)\}$`)

// indexedAccessMembers maps the member names of an object metadata expression to their types. The
// fixture's member types contain no `, optional: ` text of their own.
func indexedAccessMembers(expr string) map[string]string {
	members := map[string]string{}
	const start = `types: [{kind: 20`
	pos := strings.Index(expr, start)
	if pos < 0 {
		return members
	}
	open := pos + len("types: ")
	end := findBalanced(expr, open, '[', ']')
	if end < 0 {
		return members
	}
	props := expr[open+1 : end]
	for _, prop := range splitTop(props, ",") {
		if match := indexedAccessMemberPattern.FindStringSubmatch(prop); match != nil {
			members[match[1]] = match[2]
		}
	}
	return members
}

func indexedAccessRoute(t *testing.T, reg *registry, className string, methodName string) string {
	t.Helper()
	class := reg.classes[className]
	if class == nil {
		t.Fatalf("%s was not collected", className)
	}
	for _, method := range class.methods {
		if method.name == methodName {
			if !method.preferTypia {
				t.Fatalf("%s.%s is not a TSF verb route", className, methodName)
			}
			return method.returnMetadataText
		}
	}
	t.Fatalf("%s.%s was not collected", className, methodName)
	return ""
}

var indexedProvenance = regexp.MustCompile(`, openApiLegacyTypeName: "(?:[^"\\]|\\.)*"`)

func withoutIndexedProvenance(expr string) string {
	return indexedProvenance.ReplaceAllString(expr, "")
}

func inlineIndexedDate() string {
	return inlineIndexed(strings.TrimSuffix(indexedDateExpr, "}") + ", " + indexedDateGuardName + ": " + indexedDatePlaceholderName + "()}")
}

func inlineIndexed(expr string) string {
	return strings.TrimSuffix(expr, "}") + ", openApiInline: true}"
}

func assertIndexedAccessMembers(t *testing.T, surfaces map[string]map[string]string, want map[string]string) {
	t.Helper()
	for surface, members := range surfaces {
		for name, expected := range want {
			got, ok := members[name]
			if !ok {
				t.Errorf("%s has no %s member", surface, name)
				continue
			}
			if withoutIndexedProvenance(got) != expected {
				t.Errorf("%s.%s = %s\nwant %s", surface, name, got, expected)
			}
		}
	}
}

// An indexed access on a declaration that the text encoder cannot read used to render as unknown
// metadata, `{kind: 2, typeName: "PkgAccount['carrier']"}`, which OpenAPI rendered as an empty
// schema. That is any declaration in a package, whose imports carry no registry source, a project
// class imported through a barrel, and an inherited property. These now resolve on every
// text-encoder surface, for primitive, boolean, enum, optional, nested, union, nullable,
// NonNullable, Date, array element and package interface forms.
func TestIndexedAccessOnUnreadableDeclarationsResolves(t *testing.T) {
	reg := loadIndexedAccessFixture(t, indexedAccessFixtureFiles())
	want := map[string]string{
		"barrelCarrier":  indexedCarrier,
		"directCarrier":  indexedCarrier,
		"pkgCarrier":     indexedCarrier,
		"pkgCount":       `{kind: 7}`,
		"pkgFlag":        `{kind: 8}`,
		"pkgTier":        indexedTier,
		"pkgOwner":       `{kind: 2, typeName: "PkgAccount['owner']"}`,
		"pkgNote":        `{kind: 12, types: [{kind: 6}, {kind: 4}]}`,
		"pkgTheme":       indexedTheme,
		"pkgUnion":       `{kind: 12, types: [` + inlineIndexed(indexedCarrier) + `, {kind: 5}]}`,
		"pkgMaybe":       indexedMaybe,
		"pkgNonNull":     indexedNonNull,
		"pkgDate":        inlineIndexedDate(),
		"pkgTag":         `{kind: 6}`,
		"pkgIface":       indexedTheme,
		"pkgRegion":      `{kind: 2, typeName: "PkgAccount['region']"}`,
		"pkgInherited":   indexedInherited,
		"pkgUpdatedAt":   inlineIndexedDate(),
		"localInherited": indexedInherited,
	}
	for name, expr := range want {
		switch name {
		case "pkgDate", "pkgUpdatedAt", "pkgUnion", "pkgRegion", "pkgOwner":
		default:
			want[name] = inlineIndexed(expr)
		}
	}
	assertIndexedAccessMembers(t, indexedAccessSurfaces(t, reg), want)
	for surface, members := range indexedAccessSurfaces(t, reg) {
		got := members["pkgMethod"]
		if !strings.Contains(got, `"tsf:hasDefault"`) || strings.Contains(got, "__tsf_runtime_") {
			t.Errorf("%s.pkgMethod = %s, want an inline HasDefault marker", surface, got)
		}
	}
}

// Indexed access types that the text encoder already resolved keep their metadata exactly. The
// values are this fixture's metadata on main before the fallback was added.
func TestIndexedAccessNoChangeCorpus(t *testing.T) {
	reg := loadIndexedAccessFixture(t, indexedAccessFixtureFiles())
	surfaces := indexedAccessSurfaces(t, reg)
	assertIndexedAccessMembers(t, surfaces, map[string]string{
		"sameCarrier":  indexedCarrier,
		"sameTier":     `{kind: 11, typeName: "SameTier", values: ["free", "pro"]}`,
		"localCarrier": indexedCarrier,
		"localCount":   `{kind: 7}`,
		"localTier":    indexedTier,
		"localOwner":   indexedOwner,
		"localTheme":   indexedTheme,
		"localUnion":   indexedUnion,
		"localMaybe":   indexedMaybe,
		"localNonNull": indexedNonNull,
		"localDate":    indexedDate,
		"localTag":     `{kind: 6}`,
		"localIface":   indexedTheme,
		"localNote":    `{kind: 6}`,
	})
	for surface, members := range surfaces {
		// The runtime import's last argument is the fixture's temporary file path.
		const region = `{kind: 16, typeName: "Region", classType: () => __tsf_runtime_import__("./region", "Region", "`
		if got := members["localRegion"]; !strings.HasPrefix(got, region) || !strings.HasSuffix(got, `/region.ts")}`) {
			t.Errorf("%s.localRegion = %s, want a runtime import of ./region", surface, got)
		}
	}

	// This route's return reaches Typia, which resolved every member through the checker before
	// the fallback existed. Its metadata is unchanged, including the members that the text encoder
	// could not resolve.
	const baseline = "8c8f68868f749cc50a681396d6960869e0af33db1ea54928816d5d4f1c035270"
	got := indexedAccessRoute(t, reg, "Controller", "list")
	if digest := fmt.Sprintf("%x", sha256.Sum256([]byte(got))); digest != baseline {
		t.Errorf("Typia route return changed (SHA-256 %s): %s", digest, got)
	}
}

// The ZynoTalk shape: a TSF route returns an array of a local interface with a member that indexes a
// class from a package. The route's return is rendered by the text encoder, which used to leave the
// member unknown.
func TestRouteInterfaceIndexingAPackageClassResolves(t *testing.T) {
	files := indexedAccessFixtureFiles()
	files["consumer.ts"] = `
import { http } from '@zyno-io/ts-server-foundation';
import { PkgAccount } from '@scope/entities';
/** Summary of an account. */
interface ISummary {
	id: string;
	displayName: string;
	carrier: PkgAccount['carrier'];
}
export class Controller {
	@http.GET()
	list(): Promise<ISummary[]> { return null as never; }
	@http.GET()
	async carriers(): Promise<PkgAccount['carrier'][]> { return []; }
}
`
	reg := loadIndexedAccessFixture(t, files)
	got := indexedAccessRoute(t, reg, "Controller", "list")
	want := `{kind: 22, type: {kind: 14, type: {kind: 18, typeName: "ISummary", types: [{kind: 20, name: "id", type: {kind: 6}, optional: false}, {kind: 20, name: "displayName", type: {kind: 6}, optional: false}, {kind: 20, name: "carrier", type: ` + inlineIndexed(indexedCarrier) + `, optional: false}]`
	if !strings.HasPrefix(withoutIndexedProvenance(got), want) {
		t.Fatalf("route return = %s\nwant it to start with %s", got, want)
	}
	want = `{kind: 22, type: {kind: 14, type: ` + inlineIndexed(indexedCarrier) + `}}`
	if got := indexedAccessRoute(t, reg, "Controller", "carriers"); withoutIndexedProvenance(got) != want {
		t.Fatalf("carriers route return = %s, want %s", got, want)
	}
}

// A key alias resolves in the consumer scope. A missing property stays unknown.
func TestUnresolvableIndexedAccessStaysUnknown(t *testing.T) {
	files := indexedAccessFixtureFiles()
	files["consumer.ts"] = `
import { PkgAccount } from '@scope/entities';
type CarrierKey = 'carrier';
export class Holder {
	byAlias: PkgAccount[CarrierKey];
	// @ts-expect-error The class does not declare this property.
	missing: PkgAccount['missing'];
}
`
	reg := loadIndexedAccessFixture(t, files)
	for name, want := range map[string]string{
		"byAlias": inlineIndexed(indexedCarrier),
		"missing": `{kind: 2, typeName: "PkgAccount['missing']"}`,
	} {
		if got := classProperty(t, reg, "Holder", name); withoutIndexedProvenance(got) != want {
			t.Errorf("Holder.%s = %s, want %s", name, got, want)
		}
	}
}
