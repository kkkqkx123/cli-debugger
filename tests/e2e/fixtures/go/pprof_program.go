// Perf fixture: Go program exposing net/http/pprof while doing CPU work.
package main

import (
	"fmt"
	"net/http"
	_ "net/http/pprof"
	"os"
	"time"
)

func busy() {
	total := 0
	for i := 0; i < 2000000; i++ {
		total += i
	}
	_ = total
}

func main() {
	addr := "127.0.0.1:16061"
	if len(os.Args) > 1 && os.Args[1] != "" {
		addr = os.Args[1]
	}
	go func() {
		_ = http.ListenAndServe(addr, nil)
	}()
	fmt.Println("pprof fixture ready on " + addr)
	for {
		busy()
		time.Sleep(10 * time.Millisecond)
	}
}
