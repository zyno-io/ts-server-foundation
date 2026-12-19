package main

import (
	"regexp"
	"strconv"
	"strings"
	"unicode"

	shimast "github.com/microsoft/typescript-go/shim/ast"
	shimchecker "github.com/microsoft/typescript-go/shim/checker"
	shimparser "github.com/microsoft/typescript-go/shim/parser"
	shimscanner "github.com/microsoft/typescript-go/shim/scanner"
)

type interfaceDocRecovery struct {
	files          []*shimast.SourceFile
	checker        *shimchecker.Checker
	names          map[string]interfaceDocName
	indexed        bool
	candidates     []*interfaceDocCandidate
	suppressed     map[int]bool
	unsafeImports  map[*fileInfo]bool
	componentNames map[string]uint8
	importAliases  map[string]string
	sharedAliases  map[string]bool
	openAPINames   map[string]uint8
}

type interfaceDocName struct {
	declaration *shimast.Node
	count       uint8
}

type interfaceDocCandidate struct {
	file      *shimast.SourceFile
	node      *shimast.Node
	recovery  *interfaceDocRecovery
	id        int
	bodyStart int
	bodyEnd   int
	checked   bool
	valid     bool
	payloads  map[int]string
}

func (reg *registry) registerInterfaceDocCandidate(file *shimast.SourceFile, text *interfaceInfo, node *shimast.Node) {
	members := node.AsInterfaceDeclaration().Members
	if members == nil || text.textNameEnd != node.Name().End() ||
		text.textBodyStart != members.Pos() || text.textBodyEnd != node.End()-1 {
		return
	}
	hasDocs := node.Flags&shimast.NodeFlagsHasJSDoc != 0
	for _, member := range members.Nodes {
		if member.Kind != shimast.KindPropertySignature || member.Name() == nil || member.Type() == nil {
			return
		}
		hasDocs = hasDocs || member.Flags&shimast.NodeFlagsHasJSDoc != 0
	}
	if !hasDocs {
		return
	}
	if reg.interfaceDocs == nil {
		reg.interfaceDocs = &interfaceDocRecovery{
			checker: reg.checker,
			names:   make(map[string]interfaceDocName),
		}
	}
	recovery := reg.interfaceDocs
	recovery.names[node.Name().Text()] = interfaceDocName{declaration: node}
	text.recovery = &interfaceDocCandidate{
		file: file, node: node, recovery: recovery, id: len(recovery.candidates),
		bodyStart: text.textBodyStart, bodyEnd: text.textBodyEnd,
	}
	recovery.candidates = append(recovery.candidates, text.recovery)
}

// Recovery cannot trust a legacy import that appears only in source text.
func (r *interfaceDocRecovery) hasUnverifiedImports(info *fileInfo) bool {
	if r == nil || info.file == nil || len(info.imports) == 0 {
		return false
	}
	if unsafe, ok := r.unsafeImports[info]; ok {
		return unsafe
	}
	verified := make(map[string]bool, len(info.imports))
	for _, stmt := range info.file.Statements.Nodes {
		if stmt.Kind != shimast.KindImportDeclaration {
			continue
		}
		decl := stmt.AsImportDeclaration()
		if decl.ImportClause == nil || decl.ModuleSpecifier == nil || !shimast.IsStringLiteral(decl.ModuleSpecifier) {
			continue
		}
		bindings := decl.ImportClause.AsImportClause().NamedBindings
		if bindings == nil || bindings.Kind != shimast.KindNamedImports {
			continue
		}
		for _, element := range bindings.AsNamedImports().Elements.Nodes {
			name := element.Name().Text()
			imported := name
			if property := element.AsImportSpecifier().PropertyName; property != nil {
				imported = property.Text()
			}
			if ref, ok := info.imports[name]; ok && ref.exportName == imported && ref.spec == decl.ModuleSpecifier.Text() {
				verified[name] = true
			}
		}
	}
	if r.unsafeImports == nil {
		r.unsafeImports = make(map[*fileInfo]bool)
	}
	unsafe := len(verified) != len(info.imports)
	r.unsafeImports[info] = unsafe
	return unsafe
}

func (reg *registry) guardRecoveredComponentName(expr, name string) string {
	if reg == nil || reg.interfaceDocs == nil || !strings.Contains(expr, recoveredDocStart) {
		return expr
	}
	recovery := reg.interfaceDocs
	recovery.indexProgram()
	if recovery.componentNames[name] > 1 || recovery.openAPINames[name] != 0 {
		return withoutRecoveredDocs(expr)
	}
	return expr
}

func (r *interfaceDocRecovery) sharedImportAlias(name string) bool {
	if r == nil {
		return false
	}
	r.indexProgram()
	return r.sharedAliases[name]
}

var recoveredOpenAPIName = regexp.MustCompile(`"openapi:name": \{kind: 10, literal: ("(?:\\.|[^"\\])*")\}`)

func (r *interfaceDocRecovery) guardOpenAPIName(expr string) string {
	if r == nil || !strings.Contains(expr, recoveredDocStart) || !strings.Contains(expr, `"openapi:name"`) {
		return expr
	}
	r.indexProgram()
	for _, match := range recoveredOpenAPIName.FindAllStringSubmatch(expr, -1) {
		name, err := strconv.Unquote(match[1])
		if err == nil && (r.openAPINames[name] > 1 || r.componentNames[name] != 0) {
			return withoutRecoveredDocs(expr)
		}
	}
	return expr
}

func (r *interfaceDocRecovery) unique(name string) bool {
	r.indexProgram()
	return r.names[name].count == 1
}

// An unrenamed import of the same declaration introduces no competing DTO under
// this name. Keep counting imports whose target is unknown, merged or different.
func (r *interfaceDocRecovery) importsInterface(node, declaration *shimast.Node) bool {
	if r.checker == nil || node.Kind != shimast.KindImportSpecifier || node.AsImportSpecifier().PropertyName != nil {
		return false
	}
	symbol := r.checker.GetSymbolAtLocation(node.Name())
	if symbol == nil || shimast.SymbolFlagsOf(symbol)&shimast.SymbolFlagsAlias == 0 ||
		!hasOnlySymbolDeclaration(symbol, node) {
		return false
	}
	target := shimchecker.Checker_getAliasedSymbol(r.checker, symbol)
	return target != nil && hasOnlySymbolDeclaration(target, declaration)
}

func hasOnlySymbolDeclaration(symbol *shimast.Symbol, node *shimast.Node) bool {
	declarations := shimast.SymbolDeclarationsOf(symbol)
	return len(declarations) == 1 && declarations[0] == node
}

func (r *interfaceDocRecovery) indexProgram() {
	if r.indexed {
		return
	}
	// Visit the whole program once, including files excluded from reflection.
	r.componentNames = make(map[string]uint8)
	r.importAliases = make(map[string]string)
	r.sharedAliases = make(map[string]bool)
	r.openAPINames = make(map[string]uint8)
	var visit func(*shimast.Node) bool
	visit = func(node *shimast.Node) bool {
		if name := interfaceDocDeclarationName(node); name != nil &&
			(name.Kind == shimast.KindIdentifier || name.Kind == shimast.KindStringLiteral) {
			key := name.Text()
			if entry, tracked := r.names[key]; tracked && entry.count < 2 && !r.importsInterface(node, entry.declaration) {
				entry.count++
				r.names[key] = entry
			}
			switch node.Kind {
			case shimast.KindClassDeclaration, shimast.KindClassExpression, shimast.KindInterfaceDeclaration,
				shimast.KindTypeAliasDeclaration, shimast.KindJSTypeAliasDeclaration:
				if r.componentNames[key] < 2 {
					r.componentNames[key]++
				}
			case shimast.KindImportSpecifier:
				specifier := node.AsImportSpecifier()
				original := key
				if specifier.PropertyName != nil {
					original = specifier.PropertyName.Text()
				}
				if previous, seen := r.importAliases[key]; seen && previous != original {
					r.sharedAliases[key] = true
				}
				r.importAliases[key] = original
			}
		}
		if node.Kind == shimast.KindTypeReference {
			name := node.AsTypeReferenceNode().TypeName
			args := node.TypeArguments()
			if name.Kind == shimast.KindIdentifier &&
				((name.Text() == "ApiName" && len(args) == 1) || (name.Text() == "ApiType" && len(args) == 2)) &&
				args[0].Kind == shimast.KindLiteralType {
				if literal := args[0].AsLiteralTypeNode().Literal; shimast.IsStringLiteral(literal) {
					key := literal.Text()
					if r.openAPINames[key] < 2 {
						r.openAPINames[key]++
					}
				}
			}
		}
		node.ForEachChild(visit)
		return false
	}
	for _, file := range r.files {
		visit(file.AsNode())
	}
	r.indexed = true
}

func interfaceDocDeclarationName(node *shimast.Node) *shimast.Node {
	switch node.Kind {
	case shimast.KindInterfaceDeclaration, shimast.KindTypeAliasDeclaration, shimast.KindJSTypeAliasDeclaration, shimast.KindTypeParameter,
		shimast.KindModuleDeclaration, shimast.KindClassDeclaration, shimast.KindClassExpression, shimast.KindEnumDeclaration,
		shimast.KindImportClause, shimast.KindImportSpecifier, shimast.KindImportEqualsDeclaration, shimast.KindNamespaceImport,
		shimast.KindVariableDeclaration, shimast.KindBindingElement, shimast.KindParameter, shimast.KindFunctionDeclaration,
		shimast.KindNamespaceExport, shimast.KindNamespaceExportDeclaration:
		return node.Name()
	case shimast.KindExportSpecifier:
		specifier := node.AsExportSpecifier()
		// An unrenamed local export exposes the original declaration. A named
		// re-export or a rename adds an exported binding under the exported name.
		if specifier.PropertyName != nil {
			return node.Name()
		}
		if node.Parent != nil && node.Parent.Parent != nil && node.Parent.Parent.Kind == shimast.KindExportDeclaration &&
			node.Parent.Parent.AsExportDeclaration().ModuleSpecifier != nil {
			return node.Name()
		}
	}
	return nil
}

func (c *interfaceDocCandidate) matchesKeys(props []utilityProperty) bool {
	members := c.node.Members()
	if len(members) != len(props) {
		return false
	}
	for i, member := range members {
		if props[i].name != interfaceDocMemberName(member) {
			return false
		}
	}
	return true
}

func interfaceDocMemberName(member *shimast.Node) string {
	switch name := member.Name(); name.Kind {
	case shimast.KindIdentifier, shimast.KindStringLiteral, shimast.KindNumericLiteral:
		return name.Text()
	}
	return ""
}

func (c *interfaceDocCandidate) validate() {
	if c.checked {
		return
	}
	c.checked = true
	if !c.recovery.unique(c.node.Name().Text()) {
		return
	}
	source := c.file.Text()
	raw := stripTypeComments(source[c.bodyStart:c.bodyEnd])
	body := normalizeTypeNewlines(raw)
	members := c.node.Members()
	index, rawPos, normalizedPos := 0, 0, 0
	keys := make(map[string]bool, len(members))
	sourceOffset := func(pos int) int {
		if len(raw) == len(body) {
			return c.bodyStart + pos
		}
		// Map normalized field boundaries back to source bytes in order.
		for normalizedPos < pos {
			if raw[rawPos] == '\r' && rawPos+1 < len(raw) && raw[rawPos+1] == '\n' {
				rawPos++
			}
			rawPos++
			normalizedPos++
		}
		return c.bodyStart + rawPos
	}
	for start, end := range interfaceFieldSpans(body) {
		field := body[start:end]
		trimmed := strings.TrimSpace(field)
		key, _, _, ok := parseField(trimmed)
		if !ok {
			continue
		}
		if index == len(members) {
			return
		}
		member := members[index]
		start += len(field) - len(strings.TrimLeftFunc(field, unicode.IsSpace))
		if interfaceDocMemberName(member) != key || key == "" || keys[key] ||
			sourceOffset(start) != shimscanner.SkipTrivia(source, member.Pos()) ||
			sourceOffset(start+len(trimmed)) != member.Type().End() {
			return
		}
		keys[key] = true
		index++
	}
	if index != len(members) {
		return
	}
	c.valid = true
}

func readRecoveredJsDoc(factory *shimast.NodeFactory, file *shimast.SourceFile, node *shimast.Node) jsDocInfo {
	if node.Flags&shimast.NodeFlagsHasJSDoc == 0 {
		return jsDocInfo{}
	}
	ranges := shimparser.GetJSDocCommentRanges(factory, nil, node, file.Text())
	if len(ranges) == 0 {
		return jsDocInfo{}
	}
	doc := ranges[len(ranges)-1]
	return parseJsDoc(file.Text()[doc.Pos():doc.End()])
}

const recoveredDocStart = "\x00tsf-doc:"

// Cached type expressions carry a reference to the original comment. Resolve
// it only for emitted metadata, and keep it separate from existing docs so size
// checks can discard recovery without rerunning type lowering.
func (c *interfaceDocCandidate) fieldReference(index int) []string {
	node := c.node
	if index >= 0 {
		node = node.Members()[index]
	}
	if node.Flags&shimast.NodeFlagsHasJSDoc == 0 {
		return nil
	}
	c.validate()
	if !c.valid {
		return nil
	}
	return []string{recoveredDocStart + strconv.Itoa(c.id) + ":" + strconv.Itoa(index) + "\x00"}
}

func (c *interfaceDocCandidate) fields(index int) string {
	if fields, ok := c.payloads[index]; ok {
		return fields
	}
	node := c.node
	if index >= 0 {
		node = node.Members()[index]
	}
	factory := shimast.NewNodeFactory(shimast.NodeFactoryHooks{})
	fields := strings.Join(readRecoveredJsDoc(factory, c.file, node).fieldItems(), ", ")
	if c.payloads == nil {
		c.payloads = make(map[int]string)
	}
	c.payloads[index] = fields
	return fields
}

// Keep the source offsets while making deferred docs valid shorthand properties
// for the indexed-access parser. The original tokens are kept for emission.
func maskRecoveredDocs(expr string) string {
	start := strings.Index(expr, recoveredDocStart)
	if start < 0 {
		return expr
	}
	masked := []byte(expr)
	for start >= 0 {
		payload := start + len(recoveredDocStart)
		size := strings.IndexByte(expr[payload:], 0)
		if size < 0 {
			break
		}
		next := payload + size + 1
		for i := start; i < next; i++ {
			masked[i] = '_'
		}
		start = strings.Index(expr[next:], recoveredDocStart)
		if start >= 0 {
			start += next
		}
	}
	return string(masked)
}

func withoutRecoveredDocs(expr string) string {
	return (*interfaceDocRecovery)(nil).render(expr, nil)
}

func (r *interfaceDocRecovery) render(expr string, sources *map[int]bool) string {
	start := strings.Index(expr, recoveredDocStart)
	if start < 0 {
		return expr
	}
	var out strings.Builder
	for start >= 0 {
		idStart := start + len(recoveredDocStart)
		end := idStart + strings.IndexByte(expr[idStart:], 0)
		if end < idStart || start < 2 || expr[start-2:start] != ", " {
			return out.String() + expr
		}
		idText, indexText, _ := strings.Cut(expr[idStart:end], ":")
		id, idErr := strconv.Atoi(idText)
		index, indexErr := strconv.Atoi(indexText)
		if idErr != nil || indexErr != nil {
			return out.String() + expr
		}
		fields := ""
		if r != nil && !r.suppressed[id] {
			if id < 0 || id >= len(r.candidates) || index < -1 || index >= len(r.candidates[id].node.Members()) {
				return out.String() + expr
			}
			fields = r.candidates[id].fields(index)
		}
		if fields == "" {
			out.WriteString(expr[:start-2])
		} else {
			out.WriteString(expr[:start])
			out.WriteString(fields)
			if sources != nil {
				if *sources == nil {
					*sources = make(map[int]bool)
				}
				(*sources)[id] = true
			}
		}
		expr = expr[end+1:]
		start = strings.Index(expr, recoveredDocStart)
	}
	out.WriteString(expr)
	return out.String()
}

func (r *interfaceDocRecovery) suppress(sources map[int]bool) {
	addRecoveredSources(&r.suppressed, sources)
	for id := range sources {
		r.candidates[id].payloads = nil
	}
}

func addRecoveredSources(target *map[int]bool, sources map[int]bool) {
	if len(sources) == 0 {
		return
	}
	if *target == nil {
		*target = make(map[int]bool)
	}
	for id := range sources {
		(*target)[id] = true
	}
}
