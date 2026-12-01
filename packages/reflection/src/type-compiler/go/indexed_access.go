package main

import (
	"math"
	"math/big"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"unicode"
	"unicode/utf8"

	shimast "github.com/microsoft/typescript-go/shim/ast"
	shimchecker "github.com/microsoft/typescript-go/shim/checker"
	schemametadata "github.com/samchon/typia/packages/typia/native/core/schemas/metadata"
)

type indexedNodeKey struct {
	kind shimast.Kind
	raw  string
}

// The text encoder sometimes splits a wrapper without passing its child node.
// Only use a unique matching access within the actual annotation being rendered.
// Never search the file or resolve a spelling against its top-level bindings.
func indexedFallbackNode(info *fileInfo, reg *registry, ctx *typeContext, raw string, kind shimast.Kind) *shimast.Node {
	root := ctx.indexedAccessNodes
	if !ctx.resolveIndexedAccess || root == nil || reg == nil || reg.checker == nil {
		return nil
	}
	file := shimast.GetSourceFileOfNode(root)
	if file == nil || file != info.file {
		return nil
	}
	if root.Kind == kind && nodeText(file, root) == raw {
		return root
	}
	if reg.indexedNodesByAnnotation == nil {
		reg.indexedNodesByAnnotation = map[*shimast.Node]map[indexedNodeKey]*shimast.Node{}
	}
	index := reg.indexedNodesByAnnotation[root]
	if index == nil {
		index = indexAnnotationNodes(file, root)
		reg.indexedNodesByAnnotation[root] = index
	}
	return index[indexedNodeKey{kind: kind, raw: raw}]
}

func indexAnnotationNodes(file *shimast.SourceFile, root *shimast.Node) map[indexedNodeKey]*shimast.Node {
	index := map[indexedNodeKey]*shimast.Node{}
	var walk func(*shimast.Node, int)
	walk = func(node *shimast.Node, depth int) {
		if depth >= 80 {
			return
		}
		if node.Kind == shimast.KindIndexedAccessType || node.Kind == shimast.KindTypeReference {
			key := indexedNodeKey{kind: node.Kind, raw: nodeText(file, node)}
			if _, duplicate := index[key]; duplicate {
				index[key] = nil
			} else {
				index[key] = node
			}
		}
		// The text encoder can render nested wrappers, but it never renders the
		// object or key of a different indexed access as a child type.
		if node.Kind == shimast.KindIndexedAccessType {
			return
		}
		node.ForEachChild(func(child *shimast.Node) bool {
			walk(child, depth+1)
			return false
		})
	}
	walk(root, 0)
	return index
}

func indexedPropertyTextExpr(info *fileInfo, reg *registry, owner *fileInfo, raw, property string, ctx *typeContext) string {
	legacy := typeExprFromResolvedText(owner, reg, property, ctx)
	if !strings.Contains(legacy, "{kind: 2, typeName: ") || !sourceTypeContainsIndexedAccessSyntax(property, map[string]bool{}) {
		return legacy
	}
	node := indexedFallbackNode(info, reg, ctx, raw, shimast.KindIndexedAccessType)
	if node == nil {
		return legacy
	}
	sources := indexedValueSources(reg.checker, node, nil)
	if len(sources) != 1 || sources[0] == nil || shimast.GetSourceFileOfNode(sources[0]) != owner.file || nodeText(owner.file, sources[0]) != property {
		return legacy
	}
	previous := ctx.indexedAccessNodes
	ctx.indexedAccessNodes = sources[0]
	defer func() { ctx.indexedAccessNodes = previous }()
	return typeExprCtx(owner, reg, property, ctx)
}

// A fixed tuple of type parameters has one unambiguous argument node per
// element, even when two arguments have identical spelling.
func indexedTupleAliasExpr(info *fileInfo, reg *registry, owner *fileInfo, alias aliasInfo, raw, expanded, legacy string, ctx *typeContext) (string, bool) {
	if alias.typeNode == nil || alias.typeNode.Kind != shimast.KindTupleType ||
		!strings.HasPrefix(expanded, "[") || !strings.HasSuffix(expanded, "]") || !strings.Contains(legacy, "{kind: 2, typeName: ") {
		return "", false
	}
	node := indexedFallbackNode(info, reg, ctx, raw, shimast.KindTypeReference)
	if node == nil || indexedAliasBody(reg.checker, node) != alias.typeNode {
		return "", false
	}
	args := node.TypeArguments()
	elements := alias.typeNode.AsTupleTypeNode().Elements.Nodes
	items := splitTop(strings.TrimSpace(expanded[1:len(expanded)-1]), ",")
	if len(items) != len(elements) {
		return "", false
	}
	original := make([]string, len(items))
	rendered := make([]string, len(items))
	for i, element := range elements {
		index := slices.Index(alias.params, nodeText(owner.file, element))
		if index < 0 || index >= len(args) || !sameTypeText(items[i], nodeText(info.file, args[index])) {
			return "", false
		}
		value := typeExprFromResolvedText(owner, reg, items[i], ctx)
		original[i] = "{type: " + value + "}"
		if access := args[index]; access.Kind == shimast.KindIndexedAccessType && isUnresolvedInternalTypeExpr(value, items[i]) {
			if checked, ok := checkerIndexedAccessExpr(reg, access, access); ok {
				value = checked
			}
		}
		rendered[i] = "{type: " + value + "}"
	}
	wrap := func(items []string) string { return "{kind: 15, types: [" + strings.Join(items, ", ") + "]}" }
	if wrap(original) != legacy {
		return "", false
	}
	return wrap(rendered), true
}

func nonNullableIndexedAccessExpr(info *fileInfo, reg *registry, owner *fileInfo, source, raw string, ctx *typeContext) string {
	inner := nonNullableTypeText(source)
	node := indexedFallbackNode(info, reg, ctx, raw, shimast.KindTypeReference)
	if node == nil || len(node.TypeArguments()) != 1 {
		return typeExprCtx(owner, reg, inner, ctx)
	}
	checker := reg.checker
	if !isTypeScriptLibSymbol(checker.GetSymbolAtLocation(node.AsTypeReferenceNode().TypeName)) {
		return typeExprCtx(owner, reg, inner, ctx)
	}
	access := indexedSourceType(checker, node.TypeArguments()[0], func(n *shimast.Node) bool {
		return n.Kind == shimast.KindIndexedAccessType
	})
	if access == nil {
		return typeExprCtx(owner, reg, inner, ctx)
	}

	// Apply NonNullable to the checked access before the fallback can expand
	// the referenced alias and bake null or undefined into the metadata.
	ctx.resolveIndexedAccess = false
	legacy := typeExprCtx(owner, reg, inner, ctx)
	ctx.resolveIndexedAccess = true
	accessRaw, _ := sourceTypeNodeText(info, access)
	if strings.HasPrefix(legacy, "{kind: 2, typeName: "+quote(accessRaw)) {
		if expr, ok := checkerIndexedAccessExpr(reg, node, access); ok {
			return expr
		}
	}
	return legacy
}

func checkerIndexedAccessExpr(reg *registry, node, access *shimast.Node) (string, bool) {
	if value, cached := reg.indexedAccessByNode[node]; cached {
		return value, value != ""
	}
	value := renderCheckedIndexedAccess(reg, node, access)
	if reg.indexedAccessByNode == nil {
		reg.indexedAccessByNode = map[*shimast.Node]string{}
	}
	reg.indexedAccessByNode[node] = value
	return value, value != ""
}

func renderCheckedIndexedAccess(reg *registry, node, access *shimast.Node) string {
	checker := reg.checker
	index := access.AsIndexedAccessTypeNode()
	objectType := checker.GetTypeFromTypeNode(index.ObjectType)
	keyType := checker.GetTypeFromTypeNode(index.IndexType)
	if objectType == nil || keyType == nil || objectType.Flags()&shimchecker.TypeFlagsAny != 0 || keyType.Flags()&shimchecker.TypeFlagsAny != 0 {
		return ""
	}
	typ := checker.GetTypeFromTypeNode(access)
	if typ == nil || indexedErrorType(typ) {
		return ""
	}
	if node != access {
		typ = checker.GetTypeFromTypeNode(node)
		if typ == nil || indexedErrorType(typ) {
			return ""
		}
	}
	if typ.Flags()&shimchecker.TypeFlagsIndexedAccess != 0 {
		// A generic access can stay deferred even when its constraint proves a
		// single literal. Wider constraints do not determine the selected type.
		constraint := checker.GetBaseConstraintOfType(typ)
		if constraint == nil || constraint.Flags()&shimchecker.TypeFlagsLiteral == 0 {
			return ""
		}
		typ = constraint
	}
	if (objectType.IsTypeParameter() || keyType.IsTypeParameter()) && typ.Flags()&shimchecker.TypeFlagsLiteral == 0 {
		return ""
	}
	sources := indexedValueSources(checker, access, nil)
	key, cacheable := indexedKey(typ, sources)
	if cacheable {
		if value, found := reg.indexedAccessResults[key]; found {
			return value
		}
	}
	renderer := indexedTypeRenderer{
		checker: checker,
		reg:     reg,
		seen:    map[*shimchecker.Type]bool{},
		memo:    map[indexedRenderKey]indexedRenderResult{},
	}
	value := renderer.render(typ, sources)
	if renderer.failed || value == "{kind: 2}" {
		value = ""
	} else if value != indexedDatePlaceholderName+"()" {
		value = strings.TrimSuffix(value, "}") + ", openApiInline: true}"
		if renderer.needsDate {
			value = strings.TrimSuffix(value, "}") + ", " + indexedDateGuardName + ": " + indexedDatePlaceholderName + "()}"
		}
	}
	if cacheable {
		if reg.indexedAccessResults == nil {
			reg.indexedAccessResults = map[indexedRenderKey]string{}
		}
		reg.indexedAccessResults[key] = value
	}
	return value
}

func indexedErrorType(typ *shimchecker.Type) bool {
	return typ.Flags()&shimchecker.TypeFlagsAny != 0 && typ.AsIntrinsicType().IntrinsicName() == "error"
}

// Source nodes are used only to order checker constituents. All type values,
// including generic substitutions and optionality, come from the checker.
func indexedSourceType(checker *shimchecker.Checker, node *shimast.Node, accept func(*shimast.Node) bool) *shimast.Node {
	seen := map[*shimast.Node]bool{}
	for node != nil && !seen[node] {
		seen[node] = true
		if accept(node) {
			return node
		}
		switch node.Kind {
		case shimast.KindParenthesizedType:
			node = node.AsParenthesizedTypeNode().Type
		case shimast.KindTypeOperator:
			if node.AsTypeOperatorNode().Operator != shimast.KindReadonlyKeyword {
				return nil
			}
			node = node.AsTypeOperatorNode().Type
		case shimast.KindTypeReference:
			node = indexedAliasBody(checker, node)
		default:
			return nil
		}
	}
	return nil
}

func indexedAliasBody(checker *shimchecker.Checker, node *shimast.Node) *shimast.Node {
	symbol := indexedTypeReferenceSymbol(checker, node)
	if decl := indexedPropertyDeclaration(symbol); decl != nil && decl.Kind == shimast.KindTypeAliasDeclaration {
		return decl.Type()
	}
	return nil
}

func indexedTypeReferenceSymbol(checker *shimchecker.Checker, node *shimast.Node) *shimast.Symbol {
	symbol := checker.GetSymbolAtLocation(node.AsTypeReferenceNode().TypeName)
	if symbol != nil && symbol.Flags&shimast.SymbolFlagsAlias != 0 {
		return shimchecker.Checker_getAliasedSymbol(checker, symbol)
	}
	return symbol
}

func indexedValueSources(checker *shimchecker.Checker, node *shimast.Node, path []*shimast.Node) []*shimast.Node {
	if len(path) >= 80 || slices.Contains(path, node) {
		return nil
	}
	index := node.AsIndexedAccessTypeNode()
	objectType := checker.GetTypeFromTypeNode(index.ObjectType)
	keyType := checker.GetTypeFromTypeNode(index.IndexType)
	if objectType == nil || keyType == nil {
		return nil
	}
	if shimchecker.IsTypeUsableAsPropertyName(keyType) {
		prop := checker.GetPropertyOfType(objectType, shimchecker.GetPropertyNameFromType(keyType))
		if decl := indexedPropertyDeclaration(prop); decl != nil && decl.Type() != nil {
			return []*shimast.Node{decl.Type()}
		}
	}
	// A numeric index into an array or tuple has no ordinary property declaration.
	if keyType.Flags()&shimchecker.TypeFlagsNumberLike != 0 {
		isElementSource := func(n *shimast.Node) bool {
			switch n.Kind {
			case shimast.KindArrayType, shimast.KindTupleType, shimast.KindIndexedAccessType:
				return true
			case shimast.KindTypeReference:
				t := checker.GetTypeFromTypeNode(n)
				return t != nil && checker.IsArrayType(t)
			}
			return false
		}
		sources := []*shimast.Node{index.ObjectType}
		if access := indexedSourceType(checker, index.ObjectType, func(n *shimast.Node) bool { return n.Kind == shimast.KindIndexedAccessType }); access != nil {
			sources = indexedValueSources(checker, access, append(path, node))
		}
		for _, source := range sources {
			decl := indexedSourceType(checker, source, isElementSource)
			if decl == nil {
				continue
			}
			switch decl.Kind {
			case shimast.KindArrayType:
				return []*shimast.Node{decl.AsArrayTypeNode().ElementType}
			case shimast.KindTupleType:
				elements := decl.AsTupleTypeNode().Elements.Nodes
				if keyType.IsNumberLiteral() {
					pos, err := strconv.Atoi(typiaLiteralExpr(keyType.AsLiteralType().Value()))
					if err != nil || pos < 0 || pos >= len(elements) {
						return nil
					}
					elements = elements[pos : pos+1]
				}
				return elements
			case shimast.KindTypeReference:
				return decl.TypeArguments()
			}
		}
	}
	if indexInfo := checker.GetIndexInfoOfType(objectType, checker.GetStringType()); indexInfo != nil && indexInfo.Declaration() != nil {
		return []*shimast.Node{indexInfo.Declaration().Type()}
	}
	return nil
}

func indexedPropertyDeclaration(prop *shimast.Symbol) *shimast.Node {
	if prop != nil && len(prop.Declarations) == 1 {
		return prop.Declarations[0]
	}
	return nil
}

type indexedTypeRenderer struct {
	checker   *shimchecker.Checker
	reg       *registry
	seen      map[*shimchecker.Type]bool
	memo      map[indexedRenderKey]indexedRenderResult
	visits    int
	bytes     int
	failed    bool
	needsDate bool
}

const (
	maxIndexedRenderNodes = 4096
	maxIndexedRenderBytes = 256 * 1024
)

type indexedRenderKey struct {
	typ    *shimchecker.Type
	source *shimast.Node
}

type indexedRenderResult struct {
	expr  string
	nodes int
}

func indexedKey(typ *shimchecker.Type, sources []*shimast.Node) (indexedRenderKey, bool) {
	switch len(sources) {
	case 0:
		return indexedRenderKey{typ: typ}, true
	case 1:
		return indexedRenderKey{typ: typ, source: sources[0]}, true
	default:
		return indexedRenderKey{}, false
	}
}

func (r *indexedTypeRenderer) unsupported() string {
	r.failed = true
	return "{kind: 2}"
}

func (r *indexedTypeRenderer) render(typ *shimchecker.Type, sources []*shimast.Node) string {
	if r.failed || typ == nil || indexedErrorType(typ) || r.visits >= maxIndexedRenderNodes || len(r.seen) >= 80 || r.seen[typ] {
		return r.unsupported()
	}
	key, cacheable := indexedKey(typ, sources)
	if cacheable {
		if entry, ok := r.memo[key]; ok {
			r.visits += entry.nodes
			r.bytes += len(entry.expr)
			if r.visits > maxIndexedRenderNodes || r.bytes > maxIndexedRenderBytes {
				return r.unsupported()
			}
			return entry.expr
		}
	}
	before := r.visits
	beforeBytes := r.bytes
	r.visits++
	r.seen[typ] = true
	defer delete(r.seen, typ)
	expr := r.renderType(typ, sources)
	r.bytes = beforeBytes + len(expr)
	if r.failed || r.bytes > maxIndexedRenderBytes {
		return r.unsupported()
	}
	if cacheable {
		r.memo[key] = indexedRenderResult{expr: expr, nodes: r.visits - before}
	}
	return expr
}

func (r *indexedTypeRenderer) renderType(typ *shimchecker.Type, sources []*shimast.Node) string {
	flags := typ.Flags()
	switch {
	case flags&shimchecker.TypeFlagsNever != 0:
		return "{kind: 0}"
	case flags&shimchecker.TypeFlagsAny != 0:
		return "{kind: 1}"
	case flags&shimchecker.TypeFlagsUnknown != 0:
		return "{kind: 2}"
	case flags&shimchecker.TypeFlagsVoid != 0:
		return "{kind: 3}"
	case flags&shimchecker.TypeFlagsUndefined != 0:
		return "{kind: 4}"
	case flags&shimchecker.TypeFlagsNull != 0:
		return "{kind: 5}"
	case flags&shimchecker.TypeFlagsEnumLike != 0:
		if expr, ok := r.enum(typ, sources); ok {
			return expr
		}
		if symbol := typ.Symbol(); symbol != nil && symbol.Flags&shimast.SymbolFlagsEnum != 0 {
			return r.unsupported()
		}
	}
	switch {
	case flags&shimchecker.TypeFlagsBigIntLiteral != 0:
		return r.unsupported()
	case flags&shimchecker.TypeFlagsLiteral != 0:
		if value := typ.AsLiteralType().Value(); value != nil {
			return "{kind: 10, literal: " + typiaLiteralExpr(value) + "}"
		}
	case flags&shimchecker.TypeFlagsString != 0:
		return "{kind: 6}"
	case flags&shimchecker.TypeFlagsNumber != 0:
		return "{kind: 7}"
	case flags&shimchecker.TypeFlagsBoolean != 0:
		return "{kind: 8}"
	case flags&shimchecker.TypeFlagsBigInt != 0:
		return "{kind: 9}"
	case flags&shimchecker.TypeFlagsNonPrimitive != 0:
		return "{kind: 17}"
	case typ.IsUnion():
		return r.union(typ, sources)
	case typ.IsIntersection():
		return r.intersection(typ.Types(), sources)
	case flags&shimchecker.TypeFlagsObject != 0:
		return r.object(typ)
	}
	return r.unsupported()
}

func (r *indexedTypeRenderer) enum(typ *shimchecker.Type, sources []*shimast.Node) (string, bool) {
	symbol := typ.Symbol()
	if symbol != nil && symbol.Flags&shimast.SymbolFlagsEnumMember != 0 {
		// A one-member enum and its member can share the same checker type.
		// Preserve the enum's name when the source actually names the enum.
		for _, source := range sources {
			ref := indexedSourceType(r.checker, source, func(node *shimast.Node) bool {
				if node.Kind != shimast.KindTypeReference {
					return false
				}
				s := indexedTypeReferenceSymbol(r.checker, node)
				return s != nil && s.Flags&shimast.SymbolFlagsEnum != 0 && r.checker.GetTypeFromTypeNode(node) == typ
			})
			if ref != nil {
				symbol = indexedTypeReferenceSymbol(r.checker, ref)
				break
			}
		}
	}
	if symbol == nil || symbol.Flags&shimast.SymbolFlagsEnum == 0 {
		return "", false
	}
	values := []string{}
	var stringsToNumbers []float64
	numbers := map[float64]bool{}
	for _, decl := range symbol.Declarations {
		if decl.Kind != shimast.KindEnumDeclaration {
			continue
		}
		for _, member := range decl.Members() {
			value := r.checker.GetConstantValue(member)
			if value == nil {
				return "", false
			}
			expr := typiaLiteralExpr(value)
			if text, ok := value.(string); ok {
				if number, coercible := indexedEnumStringNumber(text); coercible {
					stringsToNumbers = append(stringsToNumbers, number)
				}
			} else {
				number, err := strconv.ParseFloat(expr, 64)
				if err != nil || math.IsNaN(number) || math.IsInf(number, 0) {
					return r.unsupported(), true
				}
				numbers[number] = true
			}
			values = append(values, expr)
		}
	}
	if len(values) == 0 {
		return "", false
	}
	for _, number := range stringsToNumbers {
		if numbers[number] {
			return r.unsupported(), true
		}
	}
	return enumTypeExpr(enumInfo{values: values}, symbol.Name), true
}

// Check the numeric forms accepted by JavaScript's Number conversion. A
// conservative false positive leaves the projection unknown instead of
// letting the enum deserializer change a valid string member.
func indexedEnumStringNumber(raw string) (float64, bool) {
	text := strings.TrimFunc(raw, func(r rune) bool { return r == '\ufeff' || unicode.IsSpace(r) })
	if text == "" {
		return 0, true
	}
	if len(text) > 2 && text[0] == '0' {
		var base int
		switch text[1] {
		case 'x', 'X':
			base = 16
		case 'o', 'O':
			base = 8
		case 'b', 'B':
			base = 2
		}
		if base != 0 {
			var integer big.Int
			if _, ok := integer.SetString(text[2:], base); ok {
				number, _ := integer.Float64()
				return number, true
			}
			return 0, false
		}
	}
	number, err := strconv.ParseFloat(text, 64)
	return number, err == nil && !math.IsNaN(number)
}

func (r *indexedTypeRenderer) union(typ *shimchecker.Type, sources []*shimast.Node) string {
	parts := r.normalizeUnion(typ.Types())
	if len(sources) > 0 {
		ranks := map[*shimchecker.Type]int{}
		seen := map[*shimast.Node]bool{}
		for _, source := range sources {
			r.sourceRanks(source, ranks, seen, 0)
		}
		rank := func(part *shimchecker.Type) int {
			if index, ok := ranks[part]; ok {
				return index
			}
			if part.IsIntersection() {
				for _, item := range part.Types() {
					if index, ok := ranks[item]; ok {
						return index
					}
				}
			}
			return len(ranks)
		}
		parts = slices.Clone(parts)
		slices.SortStableFunc(parts, func(a, b *shimchecker.Type) int { return rank(a) - rank(b) })
	}
	shared := sharedIndexedIntersections(parts)
	shared = slices.DeleteFunc(shared, func(part *shimchecker.Type) bool {
		return part.Flags()&shimchecker.TypeFlagsObject == 0 ||
			!isIndexedFoundationAlias(part.Alias().Symbol()) && r.checker.GetPropertyOfType(part, "typia.tag") == nil
	})
	items := []string{}
	seen := map[string]bool{}
	for _, part := range parts {
		var item string
		if len(shared) == 0 {
			item = r.render(part, sources)
		} else {
			var rest []*shimchecker.Type
			for _, member := range part.Types() {
				if !slices.Contains(shared, member) {
					rest = append(rest, member)
				}
			}
			item = r.intersection(rest, sources)
		}
		if !seen[item] {
			seen[item] = true
			items = append(items, item)
		}
		if r.failed {
			return r.unsupported()
		}
	}
	expr := indexedCompositeExpr(12, items)
	if len(shared) == 0 {
		return expr
	}
	members := []string{expr}
	for _, member := range shared {
		members = append(members, r.render(member, sources))
	}
	return indexedCompositeExpr(13, members)
}

func (r *indexedTypeRenderer) intersection(parts []*shimchecker.Type, sources []*shimast.Node) string {
	primitive := slices.ContainsFunc(parts, func(part *shimchecker.Type) bool {
		return part.Flags()&(shimchecker.TypeFlagsStringLike|shimchecker.TypeFlagsNumberLike|
			shimchecker.TypeFlagsBooleanLike|shimchecker.TypeFlagsBigIntLike) != 0
	})
	items := make([]string, 0, len(parts))
	for _, part := range parts {
		object := primitive && part.Flags()&shimchecker.TypeFlagsObject != 0
		if object && r.phantomBrand(part) {
			continue
		}
		item := r.render(part, sources)
		if r.failed || object && !strings.HasPrefix(item, "{kind: 2, typeName: ") {
			return r.unsupported()
		}
		items = append(items, item)
	}
	return indexedCompositeExpr(13, items)
}

func (r *indexedTypeRenderer) phantomBrand(typ *shimchecker.Type) bool {
	// Only erase a readonly literal __brand on a primitive. Other object
	// members may carry constraints the primitive metadata cannot represent.
	properties := r.checker.GetPropertiesOfType(typ)
	if len(properties) != 1 || properties[0].Name != "__brand" || len(r.checker.GetIndexInfosOfType(typ)) != 0 ||
		r.checker.TypeHasCallOrConstructSignatures(typ) {
		return false
	}
	prop := properties[0]
	decl := indexedPropertyDeclaration(prop)
	if decl == nil || decl.Kind != shimast.KindPropertySignature || decl.ModifierFlags()&shimast.ModifierFlagsReadonly == 0 {
		return false
	}
	value := r.checker.GetTypeOfSymbol(prop)
	return value != nil && value.Flags()&shimchecker.TypeFlagsLiteral != 0
}

// The checker flattens boolean and enums when another constituent such as
// undefined is present. Restore their complete domains for runtime coercion.
func (r *indexedTypeRenderer) normalizeUnion(parts []*shimchecker.Type) []*shimchecker.Type {
	present := map[*shimchecker.Type]bool{}
	for _, part := range parts {
		present[part] = true
	}
	groups := map[*shimchecker.Type]*shimchecker.Type{}
	considered := map[*shimast.Symbol]bool{}
	addGroup := func(group *shimchecker.Type) {
		if group == nil || !group.IsUnion() || len(group.Types()) < 2 {
			return
		}
		for _, member := range group.Types() {
			if !present[member] {
				return
			}
		}
		for _, member := range group.Types() {
			groups[member] = group
		}
	}
	for _, part := range parts {
		if part.Flags()&shimchecker.TypeFlagsBooleanLiteral != 0 {
			addGroup(r.checker.GetBooleanType())
		}
		if member := part.Symbol(); member != nil && member.Flags&shimast.SymbolFlagsEnumMember != 0 {
			parent := member.Parent
			if parent != nil && !considered[parent] {
				considered[parent] = true
				addGroup(r.checker.GetDeclaredTypeOfSymbol(parent))
			}
		}
	}
	if len(groups) == 0 {
		return parts
	}
	normalized := make([]*shimchecker.Type, 0, len(parts))
	emitted := map[*shimchecker.Type]bool{}
	for _, part := range parts {
		if group := groups[part]; group != nil {
			if emitted[group] {
				continue
			}
			emitted[group] = true
			part = group
		}
		normalized = append(normalized, part)
	}
	return normalized
}

// The checker distributes intersections such as ('a' | 'b') & HasDefault.
// Keep shared constituents outside the union so reflection sees the marker
// on the entire property.
func sharedIndexedIntersections(parts []*shimchecker.Type) []*shimchecker.Type {
	if len(parts) < 2 || !parts[0].IsIntersection() {
		return nil
	}
	shared := slices.Clone(parts[0].Types())
	minParts := len(shared)
	for _, part := range parts[1:] {
		if !part.IsIntersection() {
			return nil
		}
		members := part.Types()
		minParts = min(minParts, len(members))
		shared = slices.DeleteFunc(shared, func(member *shimchecker.Type) bool { return !slices.Contains(members, member) })
		if len(shared) == 0 {
			return nil
		}
	}
	if len(shared) == minParts {
		return nil
	}
	return shared
}

func indexedCompositeExpr(kind int, items []string) string {
	if len(items) == 1 {
		return items[0]
	}
	return "{kind: " + strconv.Itoa(kind) + ", types: [" + strings.Join(items, ", ") + "]}"
}

func (r *indexedTypeRenderer) sourceRanks(node *shimast.Node, ranks map[*shimchecker.Type]int, seen map[*shimast.Node]bool, depth int) {
	if node == nil || seen[node] || depth >= 80 {
		return
	}
	seen[node] = true
	switch node.Kind {
	case shimast.KindUnionType, shimast.KindIntersectionType:
		node.ForEachChild(func(child *shimast.Node) bool {
			r.sourceRanks(child, ranks, seen, depth+1)
			return false
		})
		return
	case shimast.KindParenthesizedType, shimast.KindNamedTupleMember, shimast.KindOptionalType, shimast.KindRestType:
		r.sourceRanks(node.Type(), ranks, seen, depth+1)
		return
	case shimast.KindTypeReference:
		r.sourceRanks(indexedAliasBody(r.checker, node), ranks, seen, depth+1)
	case shimast.KindIndexedAccessType:
		for _, source := range indexedValueSources(r.checker, node, nil) {
			r.sourceRanks(source, ranks, seen, depth+1)
		}
	}
	t := r.checker.GetTypeFromTypeNode(node)
	if t != nil {
		if _, found := ranks[t]; !found {
			ranks[t] = len(ranks)
		}
	}
}

func (r *indexedTypeRenderer) object(typ *shimchecker.Type) string {
	symbol := typ.Symbol()
	if symbol != nil && symbol.Name == "Date" && r.defaultLibrarySymbol(symbol) {
		r.needsDate = true
		return indexedDatePlaceholderName + "()"
	}
	if typ.IsTupleType() {
		for _, flags := range typ.TargetTupleType().ElementFlags() {
			if flags != shimchecker.ElementFlagsRequired {
				return r.unsupported()
			}
		}
		args := shimchecker.Checker_getTypeArguments(r.checker, typ)
		items := make([]string, 0, len(args))
		for _, arg := range args {
			items = append(items, "{type: "+r.render(arg, nil)+"}")
			if r.failed {
				return r.unsupported()
			}
		}
		return "{kind: 15, types: [" + strings.Join(items, ", ") + "]}"
	}
	if r.checker.IsArrayType(typ) {
		args := shimchecker.Checker_getTypeArguments(r.checker, typ)
		if len(args) == 1 {
			return "{kind: 14, type: " + r.render(args[0], nil) + "}"
		}
	}
	if r.hasBuiltInBase(typ) {
		return r.unsupported()
	}
	if marker, ok := r.marker(typ); ok {
		return marker
	}
	if r.checker.TypeHasCallOrConstructSignatures(typ) || r.checker.GetPropertyOfType(typ, "toJSON") != nil {
		return r.unsupported()
	}

	items := []string{"kind: 18"}
	if symbol != nil && symbol.Flags&(shimast.SymbolFlagsInterface|shimast.SymbolFlagsClass) != 0 && isIdentifierName(symbol.Name) {
		items = append(items, "typeName: "+quote(symbol.Name))
	}
	for _, index := range r.checker.GetIndexInfosOfType(typ) {
		if index.KeyType() != r.checker.GetStringType() {
			return r.unsupported()
		}
		items = append(items, "index: "+r.render(index.ValueType(), nil))
	}
	props := []string{}
	for _, prop := range r.checker.GetPropertiesOfType(typ) {
		// The checker prefixes internal names for symbol keys and private fields
		// with an invalid UTF-8 byte. They are not JSON property names.
		if !utf8.ValidString(prop.Name) || prop.Name == "__proto__" {
			return r.unsupported()
		}
		if prop.Flags&(shimast.SymbolFlagsProperty|shimast.SymbolFlagsAccessor) == 0 {
			continue
		}
		propType := r.checker.GetTypeOfSymbol(prop)
		entry := utilityProperty{name: prop.Name, optional: prop.Flags&shimast.SymbolFlagsOptional != 0}
		var sources []*shimast.Node
		if decl := indexedPropertyDeclaration(prop); decl != nil {
			if decl.ModifierFlags()&(shimast.ModifierFlagsPrivate|shimast.ModifierFlagsProtected) != 0 {
				return r.unsupported()
			}
			if file := shimast.GetSourceFileOfNode(decl); file != nil {
				entry.doc = jsDocForNode(file, decl)
			}
			sources = []*shimast.Node{decl.Type()}
		}
		props = append(props, renderPropertySignature(entry, r.render(propType, sources)))
		if r.failed {
			return r.unsupported()
		}
	}
	items = append(items, "types: ["+strings.Join(props, ", ")+"]")
	return "{" + strings.Join(items, ", ") + "}"
}

func (r *indexedTypeRenderer) defaultLibrarySymbol(symbol *shimast.Symbol) bool {
	if symbol == nil || r.reg.program == nil || symbol.Flags&(shimast.SymbolFlagsClass|shimast.SymbolFlagsInterface) == 0 {
		return false
	}
	for _, decl := range symbol.Declarations {
		file := shimast.GetSourceFileOfNode(decl)
		if file != nil && r.reg.program.IsSourceFileDefaultLibrary(file.Path()) {
			return true
		}
	}
	return false
}

func (r *indexedTypeRenderer) hasBuiltInBase(typ *shimchecker.Type) bool {
	work := []*shimchecker.Type{typ}
	seen := map[*shimchecker.Type]bool{}
	for len(work) > 0 {
		base := work[len(work)-1]
		work = work[:len(work)-1]
		if base == nil || seen[base] || base.Flags()&shimchecker.TypeFlagsObject == 0 {
			continue
		}
		seen[base] = true
		if r.defaultLibrarySymbol(base.Symbol()) {
			return true
		}
		if base.ObjectFlags()&shimchecker.ObjectFlagsReference != 0 {
			base = base.Target()
		}
		if base != nil && base.AsInterfaceType() != nil {
			work = append(work, r.checker.GetBaseTypes(base)...)
		}
	}
	return false
}

func (r *indexedTypeRenderer) marker(typ *shimchecker.Type) (string, bool) {
	if alias := typ.Alias(); alias != nil && isIndexedFoundationAlias(alias.Symbol()) {
		name, args := alias.Symbol().Name, alias.TypeArguments()
		switch name {
		case "HasDefault":
			return typeAnnotationMarker("HasDefault", "tsf:hasDefault", "{kind: 4}"), true
		case "ApiName", "OnUpdate":
			if len(args) == 1 && args[0].IsStringLiteral() {
				annotation := "openapi:name"
				if name == "OnUpdate" {
					annotation = "tsf:onUpdate"
				}
				return typeAnnotationMarker(name, annotation, r.render(args[0], nil)), true
			}
			return r.unsupported(), true
		case "MySQL", "DatabaseField", "TsfDatabaseFieldTag":
			if len(args) == 1 {
				annotation := "database:field"
				if name == "MySQL" {
					annotation = "database:mysql"
				}
				expr, _ := internalDatabaseTagMarkerExpr(annotation, r.databaseOptions(args[0]))
				return expr, true
			}
			return r.unsupported(), true
		case "TypeAnnotation":
			if len(args) == 2 && args[0].IsStringLiteral() {
				annotation := args[0].AsLiteralType().Value()
				if annotation, ok := annotation.(string); ok {
					if annotation == "database:mysql" || annotation == "database:field" {
						expr, _ := internalDatabaseTagMarkerExpr(annotation, r.databaseOptions(args[1]))
						return expr, true
					}
					return typeAnnotationMarker(name, annotation, r.render(args[1], nil)), true
				}
			}
			return r.unsupported(), true
		}
	}
	// Typia tags encode their name and payload as properties of a literal type.
	// Read those literal values directly, without running the Typia renderer.
	tag := shimchecker.Checker_getTypeOfPropertyOfType(r.checker, typ, "typia.tag")
	if tag == nil {
		return "", false
	}
	tag = r.checker.GetNonNullableType(tag)
	kind := shimchecker.Checker_getTypeOfPropertyOfType(r.checker, tag, "kind")
	if kind == nil || !kind.IsStringLiteral() {
		return r.unsupported(), true
	}
	name, ok := kind.AsLiteralType().Value().(string)
	if !ok {
		return r.unsupported(), true
	}
	value := shimchecker.Checker_getTypeOfPropertyOfType(r.checker, tag, "value")
	if name == "database:mysql" || name == "database:field" {
		payload := shimchecker.Checker_getTypeOfPropertyOfType(r.checker, tag, "schema")
		if payload == nil {
			payload = value
		}
		expr, _ := internalDatabaseTagMarkerExpr(name, r.databaseOptions(payload))
		return expr, true
	}
	if (strings.HasPrefix(name, "tsf:") && name != "tsf:validator" && name != "tsf:length") || strings.HasPrefix(name, "openapi:") {
		payload := "{kind: 4}"
		if value != nil {
			payload = r.render(value, nil)
		}
		return typeAnnotationMarker("TypeAnnotation", name, payload), true
	}
	if value == nil || value.Flags()&shimchecker.TypeFlagsLiteral == 0 {
		return r.unsupported(), true
	}
	expr := typiaTagMarkerExpr(schemametadata.IMetadataTypeTag{Kind: name, Value: value.AsLiteralType().Value()})
	if expr == "" {
		return r.unsupported(), true
	}
	return expr, true
}

// Database annotations carry plain values, not reflected types. Only encode
// options whose values can be recovered directly from literal property types.
func (r *indexedTypeRenderer) databaseOptions(typ *shimchecker.Type) string {
	if typ == nil || typ.Flags()&shimchecker.TypeFlagsObject == 0 || typ.IsClass() ||
		r.checker.TypeHasCallOrConstructSignatures(typ) || len(r.checker.GetIndexInfosOfType(typ)) != 0 {
		return r.unsupported()
	}
	fields := []string{}
	for _, property := range r.checker.GetPropertiesOfType(typ) {
		if property.Flags&shimast.SymbolFlagsOptional != 0 || !utf8.ValidString(property.Name) || property.Name == "__proto__" {
			return r.unsupported()
		}
		value := r.checker.GetTypeOfSymbol(property)
		switch {
		case value == nil:
			return r.unsupported()
		case value.Flags()&shimchecker.TypeFlagsNull != 0:
			fields = append(fields, quote(property.Name)+": null")
		case value.Flags()&(shimchecker.TypeFlagsStringLiteral|shimchecker.TypeFlagsNumberLiteral|shimchecker.TypeFlagsBooleanLiteral) != 0:
			literal := value.AsLiteralType().Value()
			if literal == nil {
				return r.unsupported()
			}
			fields = append(fields, quote(property.Name)+": "+typiaLiteralExpr(literal))
		default:
			return r.unsupported()
		}
	}
	return "{" + strings.Join(fields, ", ") + "}"
}

func isIndexedFoundationAlias(symbol *shimast.Symbol) bool {
	decl := indexedPropertyDeclaration(symbol)
	if decl == nil {
		return false
	}
	file := shimast.GetSourceFileOfNode(decl)
	if file == nil {
		return false
	}
	path := filepath.ToSlash(file.FileName())
	return strings.Contains(path, "/node_modules/"+foundationPackageSpec+"/") ||
		strings.Contains(path, "/node_modules/"+reflectionPackageSpec+"/")
}
