// Perf fixture: Go program exposing fgprof (off-CPU + on-CPU) plus
// net/http/pprof while mixing CPU burn, sleep and channel blocking so the
// fgprof profile carries both on-CPU and off-CPU samples.
package main

import (
	"fmt"
	"net/http"
	_ "net/http/pprof"
	"os"
	"time"

	"github.com/felixge/fgprof"
)

func busy() {
	total := 0
	for i := 0; i < 2000000; i++ {
		total += i
	}
	_ = total
}

func worker(ch chan int) {
	for {
		select {
		case <-ch:
			busy()
		case <-time.After(50 * time.Millisecond):
			busy()
		}
	}
}

func main() {
	addr := "127.0.0.1:16061"
	if len(os.Args) > 1 && os.Args[1] != "" {
		addr = os.Args[1]
	}
	http.Handle("/debug/fgprof", fgprof.Handler())
	go func() {
		_ = http.ListenAndServe(addr, nil)
	}()
	fmt.Println("fgprof fixture ready on " + addr)
	ch := make(chan int)
	go worker(ch)
	ticker := time.NewTicker(20 * time.Millisecond)
	defer ticker.Stop()
	for {
		select {
		case <-ticker.C:
			ch <- 1
		default:
			busy()
			time.Sleep(10 * time.Millisecond)
		}
	}
}
