package main

import (
	"fmt"
	"os"
	"path/filepath"
	"strings"

	shimast "github.com/microsoft/typescript-go/shim/ast"
	shimcore "github.com/microsoft/typescript-go/shim/core"
	shimparser "github.com/microsoft/typescript-go/shim/parser"
	shimprinter "github.com/microsoft/typescript-go/shim/printer"
	shimtspath "github.com/microsoft/typescript-go/shim/tspath"
)

const (
	runtimeImportPlaceholderName    = "__tsf_runtime_import__"
	runtimeNamespacePlaceholderName = "__tsf_runtime_namespace__"
	runtimeAliasPlaceholderName     = "__tsf_runtime_alias__"
	indexedDatePlaceholderName      = "__tsf_indexed_date__"
	indexedDateGuardName            = "__tsf_indexed_date_guard__"
)

type expressionTemplate struct {
	parsed *shimast.Node
}

func parseExpressionTemplate(source string) (expressionTemplate, error) {
	source = strings.TrimSpace(source)
	if source == "" {
		return expressionTemplate{}, fmt.Errorf("generated expression is empty")
	}
	fileName := filepath.ToSlash(filepath.Join(os.TempDir(), "tsf-generated-metadata-expression.ts"))
	file := shimparser.ParseSourceFile(
		shimast.SourceFileParseOptions{FileName: shimtspath.RootedFilePath(fileName)},
		"("+source+");",
		shimcore.ScriptKindTS,
	)
	if file == nil {
		return expressionTemplate{}, fmt.Errorf("generated expression did not parse")
	}
	if diagnostics := file.Diagnostics(); len(diagnostics) != 0 {
		return expressionTemplate{}, fmt.Errorf("generated expression has %d parse diagnostic(s)", len(diagnostics))
	}
	if file.Statements == nil || len(file.Statements.Nodes) != 1 {
		return expressionTemplate{}, fmt.Errorf("generated expression did not parse as one statement")
	}
	statement := file.Statements.Nodes[0]
	if statement == nil || statement.Kind != shimast.KindExpressionStatement || statement.AsExpressionStatement().Expression == nil {
		return expressionTemplate{}, fmt.Errorf("generated expression did not parse as an expression statement")
	}
	parsed := statement.AsExpressionStatement().Expression.AsNode()
	if err := validateRuntimePlaceholders(parsed); err != nil {
		return expressionTemplate{}, err
	}
	return expressionTemplate{parsed: parsed}, nil
}

func validateRuntimePlaceholders(node *shimast.Node) error {
	var validationErr error
	var walk func(*shimast.Node)
	walk = func(current *shimast.Node) {
		if current == nil || validationErr != nil {
			return
		}
		if current.Kind == shimast.KindCallExpression {
			call := current.AsCallExpression()
			if call != nil && call.Expression != nil && call.Expression.Kind == shimast.KindIdentifier {
				name := call.Expression.Text()
				expected := -1
				switch name {
				case runtimeImportPlaceholderName:
					expected = 3
				case runtimeNamespacePlaceholderName:
					expected = 2
				case runtimeAliasPlaceholderName:
					expected = 3
				case indexedDatePlaceholderName:
					expected = 0
				}
				if expected >= 0 {
					if call.Arguments == nil || len(call.Arguments.Nodes) != expected {
						validationErr = fmt.Errorf("%s requires %d string arguments", name, expected)
						return
					}
					for _, argument := range call.Arguments.Nodes {
						if argument == nil || !shimast.IsStringLiteral(argument) {
							validationErr = fmt.Errorf("%s arguments must be string literals", name)
							return
						}
					}
				}
			}
		}
		current.ForEachChild(func(child *shimast.Node) bool {
			walk(child)
			return validationErr != nil
		})
	}
	walk(node)
	return validationErr
}

func (template expressionTemplate) materialize(ec *shimprinter.EmitContext, imports *astImportRegistry) *shimast.Node {
	if template.parsed == nil {
		panic("tsf metadata compiler: nil expression template")
	}
	cloned := ec.Factory.DeepCloneNode(template.parsed)
	var visitor *shimast.NodeVisitor
	visitor = ec.NewNodeVisitor(func(node *shimast.Node) *shimast.Node {
		if node == nil {
			return nil
		}
		if node.Kind == shimast.KindObjectLiteralExpression {
			literal := node.AsObjectLiteralExpression()
			for i, property := range literal.Properties.Nodes {
				if isIndexedDateGuard(property) {
					// Reject the entire access if the consumer cannot bind a Date
					// used anywhere in the checked projection.
					if !imports.canBindIndexedDate() {
						return indexedDateFallback(ec, literal)
					}
					properties := append([]*shimast.Node{}, literal.Properties.Nodes[:i]...)
					properties = append(properties, literal.Properties.Nodes[i+1:]...)
					node = ec.Factory.UpdateObjectLiteralExpression(literal, ec.Factory.NewNodeList(properties), literal.MultiLine)
					break
				}
			}
		}
		if replacement := materializeRuntimePlaceholder(node, imports); replacement != nil {
			return replacement
		}
		return visitor.VisitEachChild(node)
	})
	result := visitor.VisitNode(cloned)
	if containsRuntimePlaceholder(result) {
		panic("tsf metadata compiler: runtime placeholder survived AST materialization")
	}
	return result
}

func indexedDateFallback(ec *shimprinter.EmitContext, literal *shimast.ObjectLiteralExpression) *shimast.Node {
	expr := "{kind: 2}"
	for _, property := range literal.Properties.Nodes {
		name := property.Name()
		if property.Kind == shimast.KindPropertyAssignment && name != nil && name.Text() == "openApiLegacyTypeName" {
			if value := property.AsPropertyAssignment().Initializer; value != nil && shimast.IsStringLiteral(value) {
				expr = "{kind: 2, typeName: " + quote(value.Text()) + "}"
			}
			break
		}
	}
	template, err := parseExpressionTemplate(expr)
	if err != nil {
		panic(err)
	}
	return ec.Factory.DeepCloneNode(template.parsed)
}

func isIndexedDateGuard(property *shimast.Node) bool {
	if property.Kind != shimast.KindPropertyAssignment {
		return false
	}
	name := property.Name()
	value := property.AsPropertyAssignment().Initializer
	if name == nil || name.Kind != shimast.KindIdentifier || name.Text() != indexedDateGuardName || value == nil || value.Kind != shimast.KindCallExpression {
		return false
	}
	callee := value.AsCallExpression().Expression
	return callee != nil && callee.Kind == shimast.KindIdentifier && callee.Text() == indexedDatePlaceholderName
}

func materializeRuntimePlaceholder(node *shimast.Node, imports *astImportRegistry) *shimast.Node {
	if node.Kind != shimast.KindCallExpression {
		return nil
	}
	call := node.AsCallExpression()
	if call == nil || call.Expression == nil || call.Expression.Kind != shimast.KindIdentifier || call.Arguments == nil {
		return nil
	}
	args := call.Arguments.Nodes
	switch call.Expression.Text() {
	case runtimeNamespacePlaceholderName:
		if len(args) == 2 && shimast.IsStringLiteral(args[0]) && shimast.IsStringLiteral(args[1]) {
			return imports.namespace(args[0].Text(), args[1].Text())
		}
	case runtimeImportPlaceholderName:
		if len(args) == 3 && shimast.IsStringLiteral(args[0]) && shimast.IsStringLiteral(args[1]) && shimast.IsStringLiteral(args[2]) {
			return imports.member(args[0].Text(), args[1].Text(), args[2].Text())
		}
	case runtimeAliasPlaceholderName:
		if len(args) == 3 && shimast.IsStringLiteral(args[0]) && shimast.IsStringLiteral(args[1]) && shimast.IsStringLiteral(args[2]) {
			arguments := []*shimast.Node{}
			if imports.commonJS {
				arguments = append(arguments,
					imports.ec.Factory.NewIdentifier("require"),
					imports.ec.Factory.NewStringLiteral(imports.resolvedSpecifier(args[0].Text(), ""), shimast.TokenFlagsNone),
				)
			} else {
				arguments = append(arguments, imports.optionalModuleLoader(args[0].Text(), ""))
			}
			arguments = append(arguments,
				imports.ec.Factory.NewStringLiteral(args[1].Text(), shimast.TokenFlagsNone),
				imports.ec.Factory.NewStringLiteral(args[2].Text(), shimast.TokenFlagsNone),
			)
			return imports.ec.Factory.NewCallExpression(
				imports.staticMember(compactMetadataRuntimeSpec, compactMetadataAliasResolverName),
				nil,
				nil,
				imports.ec.Factory.NewNodeList(arguments),
				shimast.NodeFlagsNone,
			)
		}
	}
	return nil
}

func containsRuntimePlaceholder(node *shimast.Node) bool {
	found := false
	var walk func(*shimast.Node)
	walk = func(current *shimast.Node) {
		if current == nil || found {
			return
		}
		if current.Kind == shimast.KindIdentifier {
			name := current.Text()
			if name == runtimeImportPlaceholderName || name == runtimeNamespacePlaceholderName || name == runtimeAliasPlaceholderName || name == indexedDatePlaceholderName {
				found = true
				return
			}
		}
		current.ForEachChild(func(child *shimast.Node) bool {
			walk(child)
			return found
		})
	}
	walk(node)
	return found
}
